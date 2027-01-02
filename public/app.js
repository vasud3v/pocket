/* Hallmark · pre-emit critique: P5 H5 E4 S4 R4 V5 */
(() => {
  'use strict';

  // The edge runs on the Cloudflare free plan, whose daily request quota can be
  // exhausted. When that happens the edge answers with a 429 HTML capacity page
  // instead of the app's JSON/plain-text contract, and the UI would surface a
  // parser error. Turn that one case into readable text; everything else is
  // passed through untouched.
  const rawFetch = window.fetch.bind(window);
  const CAPACITY = 'The service is busy right now. Please try again in a couple of minutes.';
  let restartBanner = null;
  function setRestartBanner(visible, retryAfterSec = 15) {
    if (!document.body) return;
    if (!visible) {
      if (restartBanner) { restartBanner.remove(); restartBanner = null; }
      return;
    }
    if (!restartBanner) {
      restartBanner = document.createElement('div');
      restartBanner.id = 'mwp-restart-banner';
      restartBanner.setAttribute('role', 'status');
      restartBanner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9999;padding:8px 14px;background:#1f2937;color:#f9fafb;font:600 13px/1.3 system-ui,sans-serif;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.25);';
      document.body.prepend(restartBanner);
    }
    restartBanner.textContent = `Server is restarting — retrying automatically in ~${retryAfterSec}s…`;
  }
  window.fetch = async (...args) => {
    const response = await rawFetch(...args);
    if (response.status === 429 && /text\/html/i.test(response.headers.get('content-type') || '')) {
      return new Response(CAPACITY, {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
    if (reqUrl.includes('/api/')) {
      if (response.status === 503) {
        const ra = Math.max(5, Number(response.headers.get('retry-after')) || 15);
        setRestartBanner(true, ra);
      } else if (response.ok) {
        setRestartBanner(false);
      }
    }
    return response;
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const app = $('#app');

  // Two ceilings now:
  //   MAX_FILE_BYTES  - files at or below this go through Discord (unchanged)
  //   MAX_UPLOAD_BYTES- absolute limit; larger files use presigned direct
  //                     uploads to object storage and need an account.
  // The server remains authoritative; these only give early feedback.
  let MAX_FILE_BYTES = 20 * 1024 * 1024;
  let MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
  let LARGE_UPLOADS = false;
  let BATCH_CONCURRENCY = 5;
  let BATCH_ADAPTIVE = false;
  // Storage policy: files up to MAX_FILE_BYTES go to Discord, larger ones go to
  // the object bucket. The bucket may offer one visibility or a choice.
  let VISIBILITY_OPTIONS = [];
  let DEFAULT_VISIBILITY = 'public';
  const uploadConfig = fetch('/api/config', { signal: AbortSignal.timeout(5000) })
    .then(response => response.ok ? response.json() : null)
    .then(cfg => {
      if (!cfg) return;
      // 0 is a real policy: route every file to the bucket (private storage for
      // everything), so accept it instead of treating it as "unset".
      if (cfg.maxFileSize !== undefined && cfg.maxFileSize !== null && Number.isFinite(Number(cfg.maxFileSize))) {
        MAX_FILE_BYTES = Number(cfg.maxFileSize);
      }
      if (Number(cfg.maxUploadSize) > 0) MAX_UPLOAD_BYTES = Number(cfg.maxUploadSize);
      else MAX_UPLOAD_BYTES = MAX_FILE_BYTES;
      LARGE_UPLOADS = Boolean(cfg.largeUploads);
      // Reflection of the resolved limits: makes a confusing "file too large"
      // message explainable from the console instead of guesswork.
      globalThis.__mwpLimits = () => ({ MAX_FILE_BYTES, MAX_UPLOAD_BYTES, LARGE_UPLOADS, HF_PART_CONCURRENCY });
      // Parallel bucket parts: the server knows what its buckets tolerate.
      try {
        if (Number(cfg.largePartConcurrency) > 0) {
          HF_PART_CONCURRENCY = Math.max(1, Math.min(16, Number(cfg.largePartConcurrency)));
        }
      } catch { /* keep the default depth */ }
      const policy = cfg.largeUploadVisibility || {};
      if (Array.isArray(policy.options) && policy.options.length) VISIBILITY_OPTIONS = policy.options.slice(0, 3);
      if (policy.default) DEFAULT_VISIBILITY = String(policy.default);
      if (Number(cfg.batchConcurrency) > 0) BATCH_CONCURRENCY = Math.min(16, Number(cfg.batchConcurrency));
      BATCH_ADAPTIVE = Boolean(cfg.adaptiveBatches);
      return cfg;
    })
    .catch(() => {});

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value >= 1024 ** 3) return `${Math.round(value / 1024 ** 3)} GB`;
    if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`;
    if (value >= 1024) return `${Math.round(value / 1024)} KB`;
    return `${value} B`;
  }
  // Copy for the uploader hints; keeps the limit truthful instead of hardcoded.
  function uploadLimitHint() {
    if (!LARGE_UPLOADS) return `${formatBytes(MAX_UPLOAD_BYTES)} max`;
    return `${formatBytes(MAX_FILE_BYTES)} max without an account · up to ${formatBytes(MAX_UPLOAD_BYTES)} signed in`;
  }
  function tooLargeMessage(name) {
    const label = name ? `"${name}" is` : 'This file is';
    if (!LARGE_UPLOADS) return `${label} larger than the ${formatBytes(MAX_UPLOAD_BYTES)} limit. Choose a smaller file.`;
    return `${label} larger than the ${formatBytes(MAX_UPLOAD_BYTES)} limit. Choose a smaller file.`;
  }
  const needsAccountMessage = () =>
    `Files larger than ${formatBytes(MAX_FILE_BYTES)} need an account. Sign in, then try again.`;

  // Short, resumable chunk uploader. Each request is at most 4 MiB and has its
  // own deadline, so a slow link cannot hit the edge's 125 s read timeout and
  // a dropped chunk resumes from the byte count the server reports.
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  function withDeadline(signal, ms) {
    if (!signal) return typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
    if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
    return signal;
  }
  // Attach HTTP status / Retry-After so the queue can tell a 429 from a 413.
  const SERVER_UNREACHABLE_MESSAGE = 'Can\'t reach the server right now. Check your connection and try again in a moment.';
  const SERVER_UNAVAILABLE_MESSAGE = 'The server is temporarily unavailable. Please wait a moment and try again.';
  const UNEXPECTED_RESPONSE_MESSAGE = 'The server returned an unexpected response. Please try again.';
  function friendlyServerMessage(message, response) {
    const status = response && typeof response === 'object' ? Number(response.status) : Number(response);
    const text = String(message == null ? '' : message).trim();
    const lower = text.toLowerCase();
    const looksHtml = /^<!doctype\b/i.test(text) || /^<html\b/i.test(text) || /<html[\s>]/i.test(lower) || /<body[\s>]/i.test(lower);
    const isCloudflare = /cloudflare|error 1033|tunnel error|argo tunnel|cdn-cgi|ray id|origin is unreachable|web server is down/i.test(lower);
    if (isCloudflare || status === 530 || status === 521 || status === 522 || status === 523 || status === 524) {
      return SERVER_UNAVAILABLE_MESSAGE;
    }
    if (looksHtml) {
      // An HTML/error-page body means we did not get the plain-text/JSON contract.
      return SERVER_UNAVAILABLE_MESSAGE;
    }
    if (status === 502 || status === 503 || status === 504) {
      // Preserve a meaningful plain-text message from our own edge/server.
      return text || SERVER_UNAVAILABLE_MESSAGE;
    }
    return text;
  }
  function isNetworkFailure(error) {
    return !!error && !error.status && /failed to fetch|networkerror|load failed|network request failed|fetch failed|aborted|timeout|econn|enotfound|eai_again/i.test(String(error.message || error || ''));
  }
  function messageForError(error, fallback) {
    if (isNetworkFailure(error)) return SERVER_UNREACHABLE_MESSAGE;
    const msg = friendlyServerMessage(error && error.message, error);
    if (msg) return msg;
    return fallback || SERVER_UNAVAILABLE_MESSAGE;
  }
  function uploadError(message, response) {
    const raw = message == null ? '' : message;
    const error = new Error(friendlyServerMessage(raw, response) || String(raw || 'The upload could not be completed. Please try again.'));
    if (response) {
      error.status = response.status;
      const header = response.headers && response.headers.get ? response.headers.get('Retry-After') : null;
      const seconds = header && /^\d+$/.test(header.trim()) ? Number(header) : NaN;
      error.retryAfterMs = Number.isFinite(seconds) ? seconds * 1000 : 0;
    }
    return error;
  }
  const retryableStatus = status => !status || status === 408 || status === 409 || status === 429 || status >= 500;

  /* ----------------------------- upload progress -----------------------------
   * fetch() reports no upload progress at all: it fires nothing between the
   * send and the response, so a bar driven by completed chunks can only jump
   * 0% -> 40% -> 100%. XMLHttpRequest is the one browser API that reports
   * bytes as they leave the socket, so every request that carries file data
   * goes through putWithProgress().
   */
  // A browser opens about six connections per origin (HTTP/1.1), and an HTTP/2
  // stream is still limited by flow control. Uploads therefore share one budget
  // of slots instead of each taking as many as it likes: two uploads from the
  // same person then progress together instead of the second one stalling
  // behind the first, and the page's own API calls still get a connection.
  const UPLOAD_SLOTS = 5;
  const slotQueue = [];
  let slotsBusy = 0;
  function takeSlot() {
    if (slotsBusy < UPLOAD_SLOTS) {
      slotsBusy += 1;
      return Promise.resolve();
    }
    return new Promise(resolve => slotQueue.push(resolve));
  }
  function freeSlot() {
    const next = slotQueue.shift();
    if (next) next();
    else slotsBusy = Math.max(0, slotsBusy - 1);
  }

  async function putWithProgress(url, body, { headers = null, signal, onProgress, timeoutMs = 5 * 60_000 } = {}) {
    await takeSlot();
    try {
      return await putWithSlot(url, body, { headers, signal, onProgress, timeoutMs });
    } finally {
      freeSlot();
    }
  }

  function putWithSlot(url, body, { headers = null, signal, onProgress, timeoutMs = 5 * 60_000 } = {}) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        const aborted = new Error('Upload cancelled.');
        aborted.name = 'AbortError';
        reject(aborted);
        return;
      }
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url, true);
      xhr.timeout = timeoutMs;
      // The browser sets the multipart boundary itself; only explicit headers
      // are applied.
      if (headers) {
        for (const [name, value] of Object.entries(headers)) {
          try { xhr.setRequestHeader(name, value); } catch { /* forbidden header */ }
        }
      }
      const cleanup = () => { if (signal) signal.removeEventListener('abort', onAbort); };
      const onAbort = () => xhr.abort();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      if (onProgress) {
        xhr.upload.onprogress = event => {
          if (event.lengthComputable) onProgress(event.loaded, event.total);
        };
      }
      xhr.onload = () => {
        cleanup();
        const retryAfter = xhr.getResponseHeader('Retry-After');
        resolve({
          ok: xhr.status >= 200 && xhr.status < 300,
          status: xhr.status,
          text: xhr.responseText || '',
          etag: xhr.getResponseHeader('etag') || xhr.getResponseHeader('ETag') || '',
          // uploadError() and the retry backoff read this the same way they
          // read a fetch Response.
          headers: { get: name => (String(name).toLowerCase() === 'retry-after' ? retryAfter : null) },
        });
      };
      xhr.onerror = () => {
        cleanup();
        const error = new Error('network error');
        error.name = 'NetworkError';
        reject(error);
      };
      xhr.ontimeout = () => {
        cleanup();
        const error = new Error('timeout');
        error.name = 'TimeoutError';
        reject(error);
      };
      xhr.onabort = () => {
        cleanup();
        const error = new Error('Upload cancelled.');
        error.name = 'AbortError';
        reject(error);
      };
      xhr.send(body);
    });
  }

  // One progress bar per upload. Transports report raw byte counts (which
  // arrive in bursts, and reset when a part is retried); this turns them into
  // a number that only ever moves forward, eases toward the truth so the bar
  // never teleports, and derives speed and time remaining from a short window.
  function createProgressMeter({ track, bar, status, label = 'Uploading', setStatus } = {}) {
    let total = 0;
    let sent = 0;        // bytes the transport has confirmed
    let flow = 0;        // percent actually painted (monotonic)
    let goal = 0;        // percent to settle on outside the uploading phase
    let phase = 'uploading';
    let raf = 0;
    let lastFrame = 0;
    let lastText = 0;
    let lastAria = 0;
    let lastByteAt = 0;
    let rate = 0;        // bytes per second, smoothed
    let wave = 0;        // seconds spent in the "no percentage yet" state
    const samples = [];

    const writeText = text => {
      if (typeof setStatus === 'function') setStatus(text);
      else if (status) status.textContent = text;
    };

    function measure(bytes, at) {
      const previous = samples[samples.length - 1];
      if (!previous) { samples.push({ t: at, bytes }); return; }
      const dt = (at - previous.t) / 1000;
      if (dt <= 0.008) return;
      const instant = Math.max(0, (bytes - previous.bytes) / dt);
      rate = rate > 0 ? rate * 0.72 + instant * 0.28 : instant;
      samples.push({ t: at, bytes });
      while (samples.length > 2 && at - samples[0].t > 2000) samples.shift();
      if (bytes > previous.bytes) lastByteAt = at;
    }

    // The bar is driven by requestAnimationFrame through transform: scaleX,
    // which the compositor handles on its own thread. Width would force a
    // layout every frame, and a CSS transition would fight the loop - that
    // combination is what made the old fill look like it was stepping between
    // progress events instead of flowing.
    function render(now) {
      const dt = Math.min(0.12, Math.max(0.001, (now - (lastFrame || now)) / 1000));
      lastFrame = now;
      const target = phase === 'uploading' && total > 0
        ? Math.min((sent / total) * 100, 99.4) // never claim 100% before the server confirms
        : goal;
      if (target > flow) {
        // Fill at the rate bytes are actually arriving: a fast link pours in
        // quickly, a slow one creeps. The easing term smooths the bursts, and
        // the max() lets a big jump catch up instead of crawling to it.
        const perSecond = total > 0 ? (rate / total) * 100 * dt : 0;
        flow = Math.min(target, flow + Math.max(perSecond, (target - flow) * 0.16));
      } else {
        flow = target;
      }
      if (phase !== 'uploading' && Math.abs(goal - flow) > 0.05) {
        flow += (goal - flow) * 0.15;
        if (Math.abs(goal - flow) < 0.05) flow = goal;
      }
      if (track && track.classList.contains('is-indeterminate')) {
        // Nothing to measure yet: slide a fixed-width bar across the track so it
        // reads as "working", driven by this loop rather than a CSS animation.
        wave += dt;
        const width = 0.34;
        const position = ((wave / 1.25) % 1) * (1 + width) - width;
        bar.style.transform = `translateX(${(position * 100).toFixed(2)}%) scaleX(${width})`;
      } else {
        bar.style.transform = `scaleX(${(Math.max(0, Math.min(100, flow)) / 100).toFixed(4)})`;
      }

      if (track) {
        // A stall is "no bytes moved for a while". Acknowledgements alone are
        // too coarse to decide this (a 4 MiB chunk on a slow link only answers
        // every few seconds), so both signals count as movement.
        const idle = phase === 'uploading' && !track.classList.contains('is-indeterminate')
          && lastByteAt > 0 && now - lastByteAt > 2500 && flow < 99;
        track.classList.toggle('is-filling', phase === 'uploading' && !idle);
        track.classList.toggle('is-stalled', idle);
      }
      // A screen reader does not need sixty announcements a second.
      if (track && now - lastAria > 700) {
        lastAria = now;
        track.setAttribute('aria-valuenow', String(Math.round(flow)));
      }
      if (now - lastText > 160) {
        lastText = now;
        writeText(describe());
      }
      const moving = track && track.classList.contains('is-indeterminate')
        ? true
        : (phase === 'uploading' || phase === 'finalizing' || Math.abs(target - flow) > 0.05);
      raf = moving ? requestAnimationFrame(render) : 0;
    }

    function describe() {
      if (phase === 'preparing') return 'Preparing your upload…';
      if (phase === 'hashing') return 'Checking the file…';
      if (phase === 'finalizing') return 'Finishing the upload…';
      if (phase === 'processing') return 'Processing on the server…';
      if (phase === 'done') return 'Upload complete.';
      if (!total) return `${label}…`;
      const percent = Math.min(99, Math.floor((sent / total) * 100));
      const parts = [`${label} · ${percent}%`, `${formatBytes(sent)} of ${formatBytes(total)}`];
      if (rate > 0) {
        parts.push(`${formatBytes(rate)}/s`);
        const remaining = Math.max(0, total - sent) / rate;
        if (remaining >= 1) parts.push(remaining < 60 ? `${Math.round(remaining)}s left` : `${Math.ceil(remaining / 60)} min left`);
      }
      return parts.join(' · ');
    }

    function start() {
      if (!bar.style.transform) bar.style.transform = 'scaleX(0)';
      if (track) {
        track.hidden = false;
        track.classList.toggle('is-indeterminate', phase !== 'uploading' && phase !== 'done');
      }
      wave = 0;
      if (!raf) {
        lastFrame = 0;
        raf = requestAnimationFrame(render);
      }
    }

    return {
      // Byte counts from the transport. Never moves backwards, even when a
      // retried part rewinds its own counter.
      update(nextSent, nextTotal) {
        const bytes = Math.max(0, Number(nextSent) || 0);
        const size = Number(nextTotal) || 0;
        if (size > 0) total = size;
        sent = Math.max(sent, Math.min(bytes, total || bytes));
        measure(sent, performance.now());
        if (!lastByteAt) lastByteAt = performance.now();
        start();
      },
      // The server acknowledged bytes. Byte-level progress alone cannot tell a
      // fast link from a socket swallowing a retry into a dead connection, so
      // "is data still moving" is measured on acknowledgements.
      ack(bytes) {
        const at = performance.now();
        lastByteAt = at;
        measure(Math.max(sent, Math.min(Number(bytes) || 0, total || Number(bytes) || 0)), at);
      },
      // preparing | hashing | uploading | finalizing | processing | done
      setPhase(next) {
        phase = next;
        if (track) {
          track.classList.toggle('is-indeterminate', next !== 'uploading' && next !== 'done');
          if (next !== 'uploading') track.classList.remove('is-filling', 'is-stalled');
        }
        if (next === 'uploading') { samples.length = 0; rate = 0; lastByteAt = performance.now(); }
        if (next === 'finalizing') goal = 99.4;
        if (next === 'done') { goal = 100; sent = total; }
        start();
      },
      finish() {
        phase = 'done';
        goal = 100;
        sent = total;
        if (track) track.classList.remove('is-indeterminate', 'is-filling', 'is-stalled');
        start();
      },
      stop() {
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        if (track) track.classList.remove('is-filling', 'is-stalled');
      },
    };
  }

  // Resumable sessions are signed capabilities, not secrets belonging to the
  // site. Keep only the minimum needed to match a reselected file, with a TTL.
  const RESUME_KEY = 'mewpocket.uploads.v1';
  const RESUME_TTL = 30 * 60 * 1000;
  function readSessions() {
    try {
      const list = JSON.parse(localStorage.getItem(RESUME_KEY) || '[]');
      return Array.isArray(list) ? list.filter(s => s && s.createdAt > Date.now() - RESUME_TTL) : [];
    } catch { return []; }
  }
  function writeSessions(list) {
    try { localStorage.setItem(RESUME_KEY, JSON.stringify(list.slice(0, 200))); } catch { /* private mode */ }
  }
  const fileKey = file => `${file.name}|${file.size || 0}|${file.lastModified || 0}`;
  function findSession(file, time = null) {
    const key = fileKey(file);
    return readSessions().find(s => s.key === key && s.time === time) || null;
  }
  function saveSession(file, session, time = null) {
    const key = fileKey(file);
    const list = readSessions().filter(s => s.key !== key);
    list.unshift({ key, time, uploadId: session.uploadId, token: session.token, createdAt: Date.now() });
    writeSessions(list);
  }
  function clearSession(file) {
    writeSessions(readSessions().filter(s => s.key !== fileKey(file)));
  }
  const RESUME_TTL_MS = 24 * 60 * 60 * 1000;
  let foregroundUploads = 0;
  let activeUploadCount = 0;
  window.addEventListener('beforeunload', event => {
    if (activeUploadCount > 0 || foregroundUploads > 0) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  function showResumeHint() {
    if (activeUploadCount > 0 || document.querySelector('[data-resume-hint]')) return;
    const now = Date.now();
    // Prune stale sessions older than 24h so old/failed uploads never nag forever.
    const freshChunk = readSessions().filter(s => s && (!s.createdAt || now - s.createdAt < RESUME_TTL_MS));
    if (freshChunk.length !== readSessions().length) writeSessions(freshChunk);
    const allHf = typeof readHfSessions === 'function' ? readHfSessions() : [];
    const freshHf = allHf.filter(s => s && (!s.createdAt || now - s.createdAt < RESUME_TTL_MS));
    if (typeof writeHfSessions === 'function' && freshHf.length !== allHf.length) writeHfSessions(freshHf);
    const saved = [...freshChunk, ...freshHf];
    if (!saved.length) return;
    const hint = document.createElement('div');
    hint.className = 'resume-hint';
    hint.dataset.resumeHint = 'true';
    hint.setAttribute('role', 'status');
    const text = document.createElement('span');
    text.textContent = `${saved.length} unfinished upload${saved.length === 1 ? '' : 's'}. Select the same file${saved.length === 1 ? '' : 's'} to resume.`;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button button-quiet button-small';
    button.textContent = 'Choose files';
    button.addEventListener('click', () => ($('#file-input') || $('#library-file-input') || $('#album-inline-upload'))?.click());
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'button button-quiet button-small';
    dismiss.setAttribute('aria-label', 'Dismiss unfinished uploads');
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => {
      writeSessions([]);
      if (typeof writeHfSessions === 'function') writeHfSessions([]);
      hint.remove();
    });
    hint.append(text, button, dismiss);
    document.body.append(hint);
    setTimeout(() => hint.remove(), 15000);
  }
  async function sha256File(file) {
    if (!globalThis.crypto?.subtle || !file.arrayBuffer) return null;
    try {
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    } catch { return null; }
  }

  async function chunkedUpload(file, { userhash, time, sha256, signal, onProgress, onAck, session: existing } = {}) {
    let session = existing;
    if (!session) {
      const init = await fetch('/api/uploads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          originalName: file.name,
          mime: file.type || 'application/octet-stream',
          size: file.size,
          userhash: userhash || undefined,
          time: time || undefined,
          sha256: sha256 || undefined,
        }),
        signal: withDeadline(signal, 15_000),
      });
      if (!init.ok) throw uploadError((await init.text()).trim() || 'Could not start the upload.', init);
      session = await init.json();
    }
    // The server recognised these bytes and returned the existing link. No
    // chunks (and no Discord write) are needed.
    if (session.url) return { session, job: null };
    // Each successful PUT returns the new offset, so only a resumed session
    // needs a status probe. Removing the per-chunk GET cuts ~500 requests from
    // a 100 × 20 MiB batch.
    let received = 0;
    if (existing) {
      let probe;
      try {
        probe = await fetch(`/api/uploads/${session.uploadId}`, {
          headers: { 'X-Upload-Token': session.token },
          signal: withDeadline(signal, 15_000),
        });
      } catch {
        throw new Error(SERVER_UNREACHABLE_MESSAGE);
      }
      if (!probe.ok) {
        const body = (await probe.text().catch(() => '')).trim();
        if (probe.status === 404) {
          clearSession(file);
          throw uploadError('This upload session expired. Please try again.', probe);
        }
        throw uploadError(body || 'This upload session expired. Please try again.', probe);
      }
      received = (await probe.json().catch(() => ({}))).received || 0;
    }
    // Chunks used to go one at a time, so every chunk cost a full round trip of
    // idle time: on a 250 ms link that was ~1.2 s of pure waiting for an 18 MiB
    // file (measured: 6.6 s total where the bytes needed 3.0 s). Now several
    // chunks are in flight at once, each writing at its own explicit offset, so
    // the link stays busy.
    const chunkSize = Number(session.chunkSize) || 4 * 1024 * 1024;
    // Enough chunks in flight to keep the link busy, never more than the file
    // has. A 20 MiB file is five chunks, so it goes in one wave.
    const pipeline = Math.min(
      PIPELINE_DEPTH,
      Math.max(2, Math.ceil(session.size / chunkSize)),
    );
    const offsets = [];
    for (let start = received; start < session.size; start += chunkSize) {
      offsets.push({ start, end: Math.min(start + chunkSize, session.size) });
    }
    let settled = received;              // highest byte the server has acknowledged contiguously
    const sent = new Map();              // offset -> bytes of that chunk already on the wire
    let cursor = 0;
    let failure = null;

    const reportSent = () => {
      let bytes = 0;
      for (const value of sent.values()) bytes += value;
      onProgress?.(Math.min(session.size, settled + bytes), session.size);
    };

    const sendChunk = async ({ start, end }) => {
      const chunk = file.slice(start, end);
      let lastError;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (failure) throw failure;
        try {
          const response = await putWithProgress(`/api/uploads/${session.uploadId}`, chunk, {
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-Upload-Token': session.token,
              'X-Upload-Offset': String(start),
            },
            signal: withDeadline(signal, 60_000),
            timeoutMs: 60_000,
            onProgress: loaded => {
              sent.set(start, loaded);
              reportSent();
            },
          });
          const body = JSON.parse(response.text || '{}');
          if (response.status === 409) {
            // The server has a different byte count than this chunk assumed.
            // Another worker already wrote it, or an earlier one failed; the
            // caller re-reads the true offset and stops the rest.
            lastError = new Error('out of step');
            lastError.status = 409;
            lastError.received = Number(body.received) || 0;
            throw lastError;
          }
          if (!response.ok) throw uploadError(String(response.text || '').trim() || 'A chunk could not be uploaded.', response);
          sent.delete(start);
          settled = Math.max(settled, Number(body.received) || start + chunk.length);
          reportSent();
          onAck?.(settled);
          return;
        } catch (error) {
          sent.delete(start);
          reportSent();
          if (signal.aborted) throw error;
          lastError = error;
          if (error.status === 409 || !retryableStatus(error.status)) throw error;
          if (error.status === 429 && Number(error.retryAfterMs) > 2000) throw error;
          if (attempt === 2) {
            if (isNetworkFailure(error)) throw new Error(SERVER_UNREACHABLE_MESSAGE);
            throw new Error(friendlyServerMessage(error && error.message) || (error && error.message) || 'The upload stalled. Check your connection and try again.');
          }
          await sleep(Math.max(400 * 2 ** attempt, Number(error.retryAfterMs) || 0));
        }
      }
      throw lastError || new Error('A chunk could not be uploaded.');
    };

    const workers = Array.from({ length: pipeline }, async () => {
      while (!failure) {
        const index = cursor++;
        if (index >= offsets.length) return;
        try {
          await sendChunk(offsets[index]);
        } catch (error) {
          failure = failure || error;
          return;
        }
      }
    });
    await Promise.all(workers);
    if (failure) {
      if (Number(failure.status) === 409 && Number(failure.received) >= session.size) {
        // Every byte is already on the server (a retry raced the original).
        settled = session.size;
      } else {
        throw failure;
      }
    }
    const postComplete = async () => {
      try {
        return await fetch(`/api/uploads/${session.uploadId}/complete`, {
          method: 'POST',
          headers: { 'X-Upload-Token': session.token },
          signal: withDeadline(signal, 15_000),
        });
      } catch {
        throw new Error(SERVER_UNREACHABLE_MESSAGE);
      }
    };
    let done = await postComplete();
    if (done.status === 409) {
      // A chunk was left behind (its worker gave up while others finished):
      // the server reports the first hole, so fill from there and try again.
      let from = 0;
      try { from = Number(JSON.parse(await done.text()).received) || 0; } catch { /* empty body */ }
      for (let start = from; start < session.size; start += chunkSize) {
        await sendChunk({ start, end: Math.min(start + chunkSize, session.size) });
      }
      onProgress?.(session.size, session.size);
      done = await postComplete();
    }
    if (done.status !== 202) throw uploadError((await done.text()).trim() || 'Could not finish the upload.', done);
    onProgress?.(session.size, session.size);
    let job;
    try { job = await done.json(); } catch { throw uploadError('Could not finish the upload.', done); }
    return { session, job };
  }

  /* --------------------- large uploads (direct-to-bucket) --------------------
   * Files above the Discord ceiling are uploaded straight to object storage
   * with presigned multipart URLs. No large body touches this origin, so the
   * 100 MB edge request cap and the runner's disk are irrelevant.
   * The session token is a signed capability; progress survives a reload.
   */
  const HF_RESUME_KEY = 'mewpocket.hf.v1';
  const HF_RESUME_TTL = 24 * 60 * 60 * 1000;
  // Server-tunable (HF_PART_CONCURRENCY); the value from /api/config wins.
  let HF_PART_CONCURRENCY = 8;
  // Chunks in flight for the Discord path. Each one costs a round trip of
  // latency that used to be spent waiting, so the link idles less.
  const PIPELINE_DEPTH = 5;
  function readHfSessions() {
    try {
      const list = JSON.parse(localStorage.getItem(HF_RESUME_KEY) || '[]');
      return Array.isArray(list)
        ? list.filter(s => s && s.createdAt > Date.now() - HF_RESUME_TTL)
        : [];
    } catch { return []; }
  }
  function writeHfSessions(list) {
    try { localStorage.setItem(HF_RESUME_KEY, JSON.stringify(list.slice(0, 100))); } catch { /* private mode */ }
  }
  function saveHfSession(file, session, time, visibility) {
    const list = readHfSessions().filter(s => s.key !== fileKey(file));
    list.unshift({ key: fileKey(file), time, visibility, uploadId: session.uploadId, token: session.token, createdAt: Date.now() });
    writeHfSessions(list);
  }
  function clearHfSession(file) {
    writeHfSessions(readHfSessions().filter(s => s.key !== fileKey(file)));
  }

  async function largeUpload(file, { userhash, time, signal, onProgress, onAck } = {}) {
    if (!LARGE_UPLOADS) throw new Error(`Files larger than ${formatBytes(MAX_FILE_BYTES)} are not enabled on this server.`);
    if (file.size > MAX_UPLOAD_BYTES) throw new Error(tooLargeMessage(file.name));
    if (!userhash) throw new Error(needsAccountMessage());

    const visibility = chosenVisibility() || undefined;
    let session = readHfSessions().find(s => s.key === fileKey(file) && s.time === time && s.visibility === visibility) || null;
    let partSize = 0;
    let partCount = 0;
    let received = 0;
    const uploaded = new Map(); // part number -> ETag (may be empty if CORS hides it)
    const partUrls = new Map();

    const json = async (response) => {
      try { return await response.json(); } catch { return {}; }
    };

    async function init() {
      const response = await fetch('/api/hf/uploads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          originalName: file.name,
          mime: file.type || 'application/octet-stream',
          size: file.size,
          userhash,
          time: time || undefined,
          visibility,
        }),
        signal: withDeadline(signal, 20_000),
      });
      if (!response.ok) {
        throw uploadError((await response.text()).trim() || 'Could not start the upload.', response);
      }
      const data = await json(response);
      session = { uploadId: data.uploadId, token: data.token };
      saveHfSession(file, session, time, visibility);
      partSize = Number(data.partSize) || 0;
      partCount = Number(data.partCount) || 0;
      for (const part of data.parts || []) partUrls.set(Number(part.number), part.url);
      received = 0;
    }

    if (session) {
      // Resume: ask the server which parts already landed. If the session is
      // gone (expired, aborted), fall back to a fresh init.
      let probe;
      try {
        probe = await fetch(`/api/hf/uploads/${session.uploadId}`, {
          headers: { 'X-Upload-Token': session.token },
          signal: withDeadline(signal, 15_000),
        });
      } catch {
        throw new Error(SERVER_UNREACHABLE_MESSAGE);
      }
      if (probe.ok) {
        const data = await json(probe);
        if (data.complete && data.url) {
          clearHfSession(file);
          return data.url;
        }
        received = Number(data.received) || 0;
        partSize = Number(data.partSize) || partSize;
        partCount = Number(data.partCount) || partCount;
        for (const part of data.parts || []) uploaded.set(Number(part.number), String(part.etag || ''));
      } else if (probe.status === 401 || probe.status === 404 || probe.status === 410) {
        clearHfSession(file);
        session = null;
      } else {
        throw uploadError((await probe.text()).trim() || 'Could not resume the upload.', probe);
      }
    }
    if (!session) await init();
    if (!partCount && partSize) partCount = Math.max(1, Math.ceil(file.size / partSize));
    if (!partCount) throw new Error('The server did not return an upload plan. Please try again.');
    onProgress?.(received, file.size);

    // Abort must release the multipart upload, not just drop the connection.
    if (signal) {
      signal.addEventListener('abort', () => {
        if (!session) return;
        fetch(`/api/hf/uploads/${session.uploadId}`, {
          method: 'DELETE',
          headers: { 'X-Upload-Token': session.token },
        }).catch(() => {});
        clearHfSession(file);
      }, { once: true });
    }

    async function urlsFor(numbers) {
      const missing = numbers.filter(number => !partUrls.has(number));
      if (!missing.length) return;
      const response = await fetch(`/api/hf/uploads/${session.uploadId}/parts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Upload-Token': session.token },
        body: JSON.stringify({ numbers: missing }),
        signal: withDeadline(signal, 15_000),
      });
      if (!response.ok) {
        throw uploadError((await response.text()).trim() || 'Could not prepare the upload.', response);
      }
      const data = await json(response);
      for (const part of data.parts || []) partUrls.set(Number(part.number), part.url);
    }

    const sizeOf = number => {
      const start = (number - 1) * partSize;
      return Math.max(0, Math.min(partSize, file.size - start));
    };

    // Parts upload concurrently, so a single counter is not enough: each part
    // reports its own bytes and the total is completed parts + everything
    // currently in flight. Without this the bar only moved when a part landed.
    const inFlight = new Map();
    const reportBytes = () => {
      let sent = received;
      for (const bytes of inFlight.values()) sent += bytes;
      onProgress?.(Math.min(sent, file.size), file.size);
    };

    async function uploadPart(number) {
      const start = (number - 1) * partSize;
      const end = Math.min(start + partSize, file.size);
      const blob = file.slice(start, end);
      let lastError;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // Re-resolve on every attempt so an expired signature is refreshed
          // instead of failing a long upload that outlived its part URLs.
          await urlsFor([number]);
          const response = await putWithProgress(partUrls.get(number), blob, {
            headers: { 'Content-Type': 'application/octet-stream' },
            signal: withDeadline(signal, 5 * 60_000),
            timeoutMs: 5 * 60_000,
            onProgress: loaded => {
              inFlight.set(number, loaded);
              reportBytes();
            },
          });
          if (!response.ok) {
            const detail = String(response.text || '').replace(/<[^>]+>/g, ' ').trim().slice(0, 160);
            if (response.status === 403) partUrls.delete(number);
            throw uploadError(detail || 'A part of the file could not be uploaded.', response);
          }
          const etag = response.etag || '';
          uploaded.set(number, etag.replace(/^"|"$/g, ''));
          inFlight.delete(number);
          received += blob.size;
          reportBytes();
          onAck?.(received);
          return;
        } catch (error) {
          // A failed attempt may have sent bytes already; drop them so the next
          // attempt counts from zero (the meter itself never rewinds).
          inFlight.delete(number);
          reportBytes();
          lastError = error;
          if (signal && signal.aborted) throw error;
          // 403 on a presigned PUT means the signature aged out; retrying with
          // a freshly signed URL is the fix.
          if (error.status !== 403 && !retryableStatus(error.status)) throw error;
          if (error.status === 429 && Number(error.retryAfterMs) > 2000) throw error;
          await sleep(500 * 2 ** attempt);
        }
      }
      throw lastError || new Error('A part of the file could not be uploaded.');
    }

    const pending = [];
    for (let number = 1; number <= partCount; number++) {
      if (!uploaded.has(number)) pending.push(number);
    }
    // One round trip gets every missing URL (2 GB is at most 64 parts), which
    // matters most after a reload when the client holds no part URLs.
    if (pending.length) await urlsFor(pending);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(HF_PART_CONCURRENCY, pending.length) }, async () => {
      while (cursor < pending.length) {
        const index = cursor++;
        await uploadPart(pending[index]);
      }
    });
    await Promise.all(workers);

    // A cross-origin PUT only exposes ETag when the bucket sends
    // Access-Control-Expose-Headers. When it does not, the server's ListParts
    // view is the authoritative source, so ask it once instead of publishing a
    // completion with empty ETags.
    const missingEtag = [...uploaded.entries()].some(([, etag]) => !etag);
    if (missingEtag) {
      try {
        const probe = await fetch(`/api/hf/uploads/${session.uploadId}`, {
          headers: { 'X-Upload-Token': session.token },
          signal: withDeadline(signal, 20_000),
        });
        if (probe.ok) {
          const data = await json(probe);
          for (const part of data.parts || []) {
            if (part.etag) uploaded.set(Number(part.number), String(part.etag));
          }
        }
      } catch { /* the completion below reports the real error */ }
    }

    const parts = [...uploaded.entries()].map(([number, etag]) => ({
      number,
      etag,
      size: sizeOf(number),
    }));
    let done;
    try {
      done = await fetch(`/api/hf/uploads/${session.uploadId}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Upload-Token': session.token },
        body: JSON.stringify({ parts }),
        signal: withDeadline(signal, 2 * 60_000),
      });
    } catch {
      throw new Error(SERVER_UNREACHABLE_MESSAGE);
    }
    if (done.status !== 202 && done.status !== 200) {
      throw uploadError((await done.text()).trim() || 'The upload could not be finished.', done);
    }
    const result = await json(done);
    if (!result.url) throw new Error('The server did not return a link. Please try again.');
    clearHfSession(file);
    onProgress?.(file.size, file.size);
    return result.url;
  }

  // Upload many files through a bounded queue. Each file goes through the same
  // resumable chunk uploader as a single-file upload. Concurrency is bounded
  // and can adapt to 429/latency feedback without changing the public API.
  function batchUploadFiles(files, { userhash, time, onUpdate, onQueue, persistHistory = true } = {}) {
    const Queue = window.UploadQueue;
    if (!Queue) return Promise.reject(new Error('The batch uploader is not available. Please refresh the page.'));
    const queue = new Queue({
      concurrency: BATCH_CONCURRENCY, persistHistory,
      adaptive: BATCH_ADAPTIVE,
      minConcurrency: 1,
      maxConcurrency: 16,
      retries: 2,
      onUpdate,
      uploader: async (file, { signal, onProgress, onStatus }) => {
        if (LARGE_UPLOADS && file.size > MAX_FILE_BYTES) {
          // Large files bypass the Discord queue entirely.
          const url = await largeUpload(file, { userhash, time, signal, onProgress });
          onStatus?.('processing');
          return url;
        }
        const sha256 = await sha256File(file);
        const existing = findSession(file, time);
        const { session, job } = await chunkedUpload(file, {
          // Temporary (timed) small uploads stay ownerless; large files in
          // the same batch still use the account hash above.
          userhash: time ? null : userhash, time, sha256, signal, onProgress, session: existing,
        });
        if (session.url) { clearSession(file); return session.url; } // server deduped it
        saveSession(file, session, time);
        onStatus?.('processing');
        let url;
        try {
          url = await pollJob(job.status_url, null, signal);
        } catch (err) {
          saveSession(file, session, time); // keep the token so a reload can resume
          throw err;
        }
        clearSession(file);
        return url;
      },
    });
    queue.add(files);
    onQueue?.(queue); // expose it before run() emits the first progress update
    return queue.run().then(() => queue);
  }

  const icons = {
    cat: '<path d="m4 8 1.3-4 3.2 2h3L14.7 4 16 8v5a6 6 0 0 1-12 0z"/><path d="M8 12h.01M12 12h.01M9 16h2"/>',
    upload: '<path d="M12 16V4m0 0L7 9m5-5 5 5"/><path d="M20 16v4H4v-4"/>',
    folder: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H10l2 2h6.5A2.5 2.5 0 0 1 21 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    grid: '<rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="5" rx="2"/><rect x="13" y="10" width="8" height="11" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.6 9a2.5 2.5 0 1 1 4.4 1.6c-1.1 1.1-2 1.4-2 3.4M12 17h.01"/>',
    arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
    shield: '<path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11z"/><path d="m9 12 2 2 4-4"/>',
    spark: '<path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="m19 14 .8 2.2L22 17l-2.2.8L19 20l-.8-2.2L16 17l2.2-.8z"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
    file: '<path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10z"/><path d="M13 3v7h7M8 15h8m-8 4h8"/>',
    external: '<path d="M14 3h7v7m0-7-10 10"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    play: '<path d="M8 5.5v13l11-6.5z"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    trash: '<path d="M3 6h18m-2 0-.9 14H5.9L5 6m4 0V4h6v2m-5 4v6m4-6v6"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3"/>',
    send: '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>',
    album: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 16l3-3 3 3 2-2 3 3"/><circle cx="9" cy="9" r="1"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    arrowLeft: '<path d="M19 12H5m6-6-6 6 6 6"/>',
    chevronLeft: '<path d="m15 18-6-6 6-6"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
    expand: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
  };
  const icon = (name, small = false) => `<svg class="icon${small ? ' icon-sm' : ''}" aria-hidden="true" viewBox="0 0 24 24">${icons[name] || icons.file}</svg>`;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const path = location.pathname;
  const isLitterbox = path === '/litterbox.php';
  const userPath = path.startsWith('/user/');
  const page = path === '/' || path === '/nofun.php' ? 'home'
    : path === '/litterbox.php' ? 'litterbox'
    : path === '/faq.php' ? 'faq'
    : path === '/tools.php' ? 'tools'
    : path === '/legal.php' ? 'legal'
    : path === '/contact.php' ? 'contact'
    : path === '/user/login.php' ? 'login'
    : path === '/user/register.php' ? 'register'
    : path === '/user/forgotpassword.php' ? 'forgot'
    : path === '/user/index.php' ? 'library'
    : path === '/user/albums.php' ? 'albums'
    : path === '/user/settings.php' ? 'settings'
    : path.startsWith('/a/') ? 'album'
    : 'notfound';
  const header = () => {
    const signedIn = /(?:^|;\s*)userhash=[^;]+/.test(document.cookie);
    const extra = signedIn && !userPath
      ? '<span class="header-account-links"><a href="/user/index.php">My files</a><a href="/user/albums.php">Albums</a><a href="/vault">Vault</a><a href="/user/settings.php">Settings</a></span>'
      : '';
    return `<header class="legacy-page-header"><a class="home-button" href="/">Home</a>${extra}</header>`;
  };
  const footer = () => `<footer class="legacy-footer"><a href="/faq.php">FAQ</a><a href="/legal.php">Terms & privacy</a><a href="/contact.php">Contact</a><button class="theme-toggle" data-theme-toggle type="button" aria-pressed="false">Dark theme</button></footer>`;
  const shell = (active, content) => `<div class="classic-dashboard">${header()}<main id="main" class="legacy-content account-layout"><nav class="account-nav" aria-label="Account navigation"><span class="account-identity"><span class="account-avatar" data-avatar aria-hidden="true"></span><span>Signed in as <strong data-username></strong></span></span><a href="/user/index.php" ${active === 'library' ? 'aria-current="page"' : ''}>My files</a><a href="/user/albums.php" ${active === 'albums' ? 'aria-current="page"' : ''}>Albums</a><a href="/vault">Vault</a><a href="/user/settings.php" ${active === 'settings' ? 'aria-current="page"' : ''}>Settings</a><a href="/user/index.php#library-upload-panel" class="account-upload">Upload</a><button type="button" class="account-logout" data-logout>Sign out</button></nav><section class="legacy-user-panel">${content}</section></main>${footer()}</div>`;


  function homeMarkup(temporary = false) {
    // `userhash` is only set when an account session starts, so the public
    // upload page can show member links instead of sign-in links once logged in.
    const signedIn = /(?:^|;\s*)userhash=[^;]+/.test(document.cookie);
    const accountLinks = signedIn
      ? '<a href="/user/index.php">My files</a><a href="/user/albums.php">Albums</a><a href="/vault">Vault</a><a href="/user/settings.php">Settings</a>'
      : '<a href="/user/login.php">Sign in</a><a href="/user/register.php">Create account</a>';
    const links = `${accountLinks}<a href="/faq.php">FAQ</a><a href="/tools.php">Tools</a><a href="#artwork" data-gallery>Artwork</a><a href="/legal.php">Legal / Privacy</a><a href="/contact.php">Contact</a><a href="/litterbox.php">Temporary uploads</a><button class="theme-toggle" data-theme-toggle type="button" aria-pressed="false">Dark theme</button>`;
    return `<div class="classic-home ${temporary ? 'is-temporary' : ''}">
      <main id="main" class="classic-main">
      <section class="classic-uploader" aria-label="Upload a file"><div class="upload-panel" id="panel-file"><label class="dropzone" id="dropzone" for="file-input"><input class="file-picker" id="file-input" type="file" multiple aria-label="Select one or more files to upload" aria-describedby="limit-hint sharing-hint"><span class="dropzone-title">Select or drop a file</span><span class="dropzone-hint">or tap to choose from your device · <span id="limit-hint">Checking limits…</span></span><span class="upload-file-name" id="file-name"></span></label></div>
      <div class="urlUploads"><p><button class="classic-link" id="tab-url" type="button" aria-expanded="false" aria-controls="url-form">Upload via URL</button></p><form class="url-form" id="url-form" hidden><label class="field-label" for="file-url">Paste a direct file link</label><div class="url-input-row"><input class="field" id="file-url" name="url" type="url" placeholder="https://example.com/file.png" required><button class="classic-go" type="submit">Upload</button></div><button class="classic-link" id="tab-file-return" type="button" aria-controls="panel-file">Choose a file instead</button></form></div>${temporary ? '<div class="classic-expiry"><label for="expiry">Remove after</label><select id="expiry" class="select-small"><option value="1h">1 hour</option><option value="12h">12 hours</option><option value="24h" selected>24 hours</option><option value="72h">72 hours</option></select><small class="field-hint">The link works until this time, then the file is removed.</small></div>' : '<input id="expiry" type="hidden" value="">'}<div id="storage-options"></div>
      <div class="upload-status" id="upload-status" role="status" aria-live="polite"></div><div class="progress-track" id="progress-track" role="progressbar" aria-label="Upload progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" hidden><span id="progress-bar"></span></div><div id="upload-result"></div></section>
      <section class="pocket-recent" aria-label="Recent uploads" hidden>
        <div><strong>Recent uploads</strong><button type="button" id="clear-recent">Clear list</button></div>
        <ul></ul><small>Saved in this tab. Clearing the list keeps your files online.</small>
      </section>
      <nav class="classic-nav" aria-label="Main navigation">${accountLinks}<a href="/faq.php">FAQ</a><a href="/tools.php">Tools</a><a href="#artwork" data-gallery>Artwork</a><a href="/legal.php">Terms &amp; privacy</a><a href="/contact.php">Contact</a><a href="/litterbox.php">Temporary uploads</a><button class="theme-toggle" data-theme-toggle type="button" aria-pressed="false">Dark theme</button></nav>
      <details class="mobile-nav"><summary>Menu</summary><nav aria-label="Mobile navigation">${links}</nav></details>
      <section class="classic-support"><p><strong>Simple file sharing, with clear limits.</strong></p><div class="classic-support-links"><a href="/faq.php">How uploads work</a><a href="/tools.php">Upload options</a>${signedIn ? '<a href="/user/settings.php">Account settings</a>' : '<a href="/user/register.php">Create an account</a>'}</div></section>${temporary ? '<section class="classic-notice"><a href="/">Switch to uploads without expiration</a></section>' : '<section class="classic-notice"><b>Need a temporary link?</b><br><a href="/litterbox.php">Use temporary uploads</a> to choose when the file expires.</section>'}<p class="classic-privacy-note" id="sharing-hint"></p>
      <footer class="legacy-footer"><a href="/contact.php">Contact</a></footer></main></div>`;
  }

  function mountArtworks(variant = 'page') {
    const root = app.firstElementChild;
    if (!root) return;
    // Remove stale artwork when re-rendering.
    root.querySelectorAll('.legacy-artwork').forEach(el => el.remove());

    const isHome = variant === 'home';
    const suffix = isHome ? 'home-artwork' : 'page-artwork';

    const topArtwork = document.createElement('img');
    topArtwork.className = `legacy-artwork top-left-waifu ${suffix}`;
    topArtwork.dataset.fallback = '/assets/waifu/top-left/upside-down-twin-tails-01.webp';
    topArtwork.alt = '';
    topArtwork.setAttribute('aria-hidden', 'true');

    const bottomArtwork = document.createElement('img');
    bottomArtwork.className = `legacy-artwork bottom-right-waifu ${suffix}`;
    bottomArtwork.dataset.fallback = '/assets/mewpocket-qts/1363382418078.png';
    bottomArtwork.alt = '';
    bottomArtwork.setAttribute('aria-hidden', 'true');

    root.prepend(bottomArtwork, topArtwork);
    initArtworkRotation({ topLeft: topArtwork, bottomRight: bottomArtwork });
  }

  function initHomeLayout() {
    const home = $('.classic-home');
    if (!home) return;
    const main = $('.classic-main', home);
    if (!main) return;

    home.classList.add('mewpocket-home');

    const brandHero = document.createElement('header');
    brandHero.className = 'home-brand-hero';
    brandHero.innerHTML = `<h1 class="home-brand-title"><a class="home-brand-wordmark" href="/" aria-label="Mew Pocket home"><img class="home-brand-symbol" src="/assets/mewpocket.svg?v=70f0dd018958" width="64" height="64" alt=""><span>Mew <span class="home-brand-accent">Pocket</span></span></a></h1>`;
    main.prepend(brandHero);

    mountArtworks('home');
    for (const link of $$('[data-gallery]', home)) {
      link.onclick = event => {
        event.preventDefault();
        showArtworkGallery();
      };
    }
    if (location.hash === '#artwork') showArtworkGallery();
  }

  function artworkCollection() {
    try {
      const choice = localStorage.getItem('mewpocket.artwork');
      return choice === 'kasuga' || choice === 'classic' ? choice : 'all';
    } catch { return 'all'; }
  }

  async function readArtwork(classic) {
    const url = classic ? '/assets/waifu/classic-manifest.json?v=1ac49adc72ad' : '/assets/waifu/manifest.json?v=70612a859a33';
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Artwork manifest unavailable');
    const manifest = await response.json();
    const entries = key => (Array.isArray(manifest[key]) ? manifest[key] : [])
      .filter(entry => typeof entry?.src === 'string' && (entry.src.startsWith('/assets/waifu/') ||
        (classic && entry.src.startsWith('/assets/mewpocket-qts/'))));
    return { revision: manifest.revision, tops: entries('topLeft'), bottoms: entries('bottomRight') };
  }

  async function readAllArtwork() {
    const results = await Promise.allSettled([readArtwork(false), readArtwork(true)]);
    const loaded = results.filter(result => result.status === 'fulfilled').map(result => result.value);
    if (!loaded.length) throw new Error('Artwork manifests unavailable');
    const unique = list => [...new Map(list.map(item => [item.src, item])).values()];
    return {
      revision: loaded.map(item => item.revision).join('+'),
      tops: unique(loaded.flatMap(item => item.tops)),
      bottoms: unique(loaded.flatMap(item => item.bottoms))
    };
  }

  window.addEventListener('hashchange', () => {
    if (!$('.classic-home')) return;
    if (location.hash === '#artwork') showArtworkGallery();
    else $('#art-gallery')?.close();
  });

  async function showArtworkGallery() {
    if ($('#art-gallery')) return;
    const dialog = document.createElement('dialog');
    dialog.id = 'art-gallery';
    dialog.setAttribute('aria-labelledby', 'gallery-title');
    dialog.innerHTML = `<header><h2 id="gallery-title">Corner artwork</h2>
      <button type="button" class="button button-quiet" autofocus>Close</button></header>
      <div class="art-scroll">
        <p>Open any illustration at full size. <a href="/tools.php#corner-art">Change collection</a></p>
        <div role="status">Loading artwork…</div>
        <div class="art-sections"></div>
      </div>`;
    document.body.append(dialog);
    $('button', dialog).onclick = () => dialog.close();
    dialog.onclose = () => {
      dialog.remove();
      if (location.hash === '#artwork') history.replaceState(null, '', location.pathname + location.search);
    };
    dialog.showModal();
    const results = await Promise.allSettled([readArtwork(false), readArtwork(true)]);
    const seen = new Set();
    function section(title, entries, portraits) {
      const group = document.createElement('section');
      const heading = document.createElement('h3');
      const grid = document.createElement('div');
      grid.className = portraits ? 'art-grid art-portraits' : 'art-grid';
      for (const item of entries) {
        if (seen.has(item.src)) continue;
        seen.add(item.src);
        const link = document.createElement('a');
        link.href = item.src;
        link.target = '_blank';
        link.rel = 'noopener';
        const image = new Image();
        image.loading = 'lazy';
        image.decoding = 'async';
        image.alt = '';
        image.src = item.src;
        const name = document.createElement('span');
        name.textContent = item.character
          ? item.character + (item.src.includes('with_a_camera') ? ' · Camera' : '')
          : 'No. ' + String(grid.childElementCount + 1).padStart(2, '0');
        link.append(image, name);
        grid.append(link);
      }
      heading.textContent = title + ' · ' + grid.childElementCount;
      group.append(heading, grid);
      $('.art-sections', dialog).append(group);
    }
    const [portraits, classic] = results;
    if (portraits.value) {
      section('Mew Pocket · Top left', portraits.value.tops, true);
      section('Kasuga · Bottom right', portraits.value.bottoms, true);
    }
    if (classic.value) {
      section('Classic · Top left', classic.value.tops);
      section('Classic · Bottom right', classic.value.bottoms);
    }
    $('[role=status]', dialog).textContent = seen.size + ' illustrations' +
      (results.some(r => r.status === 'rejected') ? ' · Some artwork could not load. Reopen to retry.' : '');
  }

  async function initArtworkRotation(corners) {
    const collection = artworkCollection();
    let pair;
    try {
      const { revision, tops, bottoms } = collection === 'all'
        ? await readAllArtwork()
        : await readArtwork(collection === 'classic');
      // Advance through all bottom images once per cycle. Choose a different
      // portrait for the upper corner, skipping the character already shown.
      const key = 'mewpocket-cycle:' + revision;
      let state;
      try { state = JSON.parse(sessionStorage.getItem(key)); } catch {}
      const index = Number.isSafeInteger(state?.index) && state.index >= 0
        ? state.index % bottoms.length : Math.floor(Math.random() * bottoms.length);
      const bottom = bottoms[index];
      const eligible = tops.filter(item => (item.character || item.src) !== (bottom.character || bottom.src));
      // Prefer the least recently seen eligible portrait, even when two
      // bottom images depict the same character.
      const recent = Array.isArray(state?.recent) ? state.recent : [];
      eligible.sort((a, b) => recent.indexOf(a.src) - recent.indexOf(b.src));
      const top = eligible[0];
      pair = { topLeft: top.src, bottomRight: bottom.src };
      const next = { index: index + 1, recent: [...recent.filter(src => src !== top.src), top.src] };
      try { sessionStorage.setItem(key, JSON.stringify(next)); } catch {}
    } catch { /* The bundled pair is available even if the manifest fails. */ }
    const paint = async selection => {
      const decoded = await Promise.all(Object.entries(corners).map(async ([corner, image]) => {
        const preload = new Image();
        preload.src = selection?.[corner] || image.dataset.fallback;
        await preload.decode();
        return { image, src: preload.src };
      }));
      for (const { image, src } of decoded) if (image.isConnected) image.src = src;
    };
    try { await paint(pair); }
    catch {
      // A broken download should not leave a broken-image icon in either corner.
      for (const image of Object.values(corners)) {
        image.onerror = () => { image.hidden = true; };
        if (image.isConnected) image.src = image.dataset.fallback;
      }
    }
  }

  const pages = {
    faq: {
      title: 'Frequently asked questions', eyebrow: 'HELP & HOW-TO',
      intro: 'Clear answers about uploads, links, accounts, temporary files, and privacy.',
      body: `<section class="faq-section"><h2>Uploading</h2>
        <article class="faq-item"><h3>How do I upload a file?</h3><p>On the <a href="/">upload page</a>, select a file or drag one onto the upload area. You can also choose <strong>Upload via URL</strong> and paste a direct HTTP or HTTPS link. When the upload finishes, you’ll get a link you can copy and share.</p></article>
        <article class="faq-item"><h3>Do I need an account?</h3><p>No. You can upload without signing in. If you want files listed in a personal library and available for deletion, sign in before uploading. Files uploaded while signed out are not attached to an account.</p></article>
        <article class="faq-item"><h3>What is the file size limit?</h3><p>Small files upload without an account, up to the limit shown on the upload page. Larger files, up to the maximum shown there, require a signed-in account. The same limits apply to files fetched from a URL. Files over the limit are rejected before they are saved.</p></article>
        <article class="faq-item"><h3>Which file types are blocked?</h3><p>The service blocks <code>.exe</code>, <code>.scr</code>, <code>.doc</code>, and <code>.jar</code> files. If a file is refused, choose a permitted file type instead; changing a filename extension does not make unsafe content safe.</p></article>
        <article class="faq-item"><h3>Why did my URL upload fail?</h3><p>The link must use HTTP or HTTPS and point to a file the server can fetch without signing in. The source site may block automated requests, the link may have expired, or the file may exceed the size limit or use a blocked type. Try a direct download link or select the file from your device.</p></article>
        <article class="faq-item"><h3>Does the service change my file?</h3><p>The service stores the uploaded bytes and serves the file with its recorded content type. It does not provide an editor, transcoder, virus scanner, or image optimizer.</p></article>
      </section><section class="faq-section"><h2>Links, storage, and privacy</h2>
        <article class="faq-item"><h3>Where are files actually stored?</h3><p>This is an experimental build. File bytes are stored on managed cloud storage and served through short-lived signed links. Local disk is used only briefly while a file is being transferred, then removed. Do not use this service for confidential or irreplaceable files.</p></article>
        <article class="faq-item"><h3>Who can open a file link?</h3><p>Anyone who has the direct link can request the file. Links are not password protected, and this app does not provide a public search page. Treat a link as public once you share it, and do not use this service for confidential files.</p></article>
        <article class="faq-item"><h3>How long do regular uploads stay online?</h3><p>Regular uploads have no automatic expiry in this version. A signed-in owner can remove their own files from the library. Signed-out uploads are not attached to an owner and cannot currently be removed through the website, so use temporary uploads when you need automatic cleanup.</p></article>
        <article class="faq-item"><h3>How do temporary uploads work?</h3><p>Open <a href="/litterbox.php">Temporary uploads</a>, choose an expiry of 1, 12, 24, or 72 hours, then upload a file or a direct URL. The service removes the file after its expiry time. Expiry is a cleanup setting, not a privacy control while the link is active.</p></article>
        <article class="faq-item"><h3>Can I delete a file?</h3><p>Sign in before uploading. In <a href="/user/index.php">My files</a>, use the delete control beside a file you own. Deleting the file also makes its existing link stop working. Signed-out uploads cannot be deleted from the current interface.</p></article>
      </section><section class="faq-section"><h2>Accounts and albums</h2>
        <article class="faq-item"><h3>What do I need to create an account?</h3><p>Choose a username with 3–25 letters, numbers, or underscores, enter a valid email address, and use a password of at least 8 characters. Sign in before uploading so files are associated with your library.</p></article>
        <article class="faq-item"><h3>I forgot my password. Can I reset it?</h3><p>Self-service password reset is not configured in this build. Use the <a href="/contact.php">contact form</a> to ask the site operator for help. The form records a message locally; it does not send email automatically.</p></article>
        <article class="faq-item"><h3>What is an album?</h3><p>An album groups files from your account into one shareable page. Open <a href="/user/albums.php">Albums</a>, create an album, add a title, optionally add a description, then select one or more files. Anyone with the album link can view its contents.</p></article>
      </section>`
    },
    tools: {
      title: 'Upload and sharing tools', eyebrow: 'WHAT YOU CAN DO',
      intro: 'Pick the upload method that fits, then share the link you receive.',
      body: `<section class="tool-section" id="corner-art"><h2>Corner artwork</h2>
        <label for="art-collection">Illustrations on this device</label>
        <select class="select-small" id="art-collection"><option value="all">All artwork</option><option value="classic">Classic collection</option><option value="kasuga">Plum &amp; Kasuga</option></select>
        <p>The bottom-right illustration changes on each page load. <a href="/#artwork">Browse all artwork</a> · <a href="/">View homepage</a> · <a href="/legal.php#artwork">Artist credits</a></p></section>
        <section class="tool-section"><h2>Upload from your device</h2><ol><li>Open the <a href="/">upload page</a>.</li><li>Tap the upload area or drag a file onto it.</li><li>Wait for the completion message, then copy the generated link.</li></ol><p>Small files upload without an account; larger files require one. Files ending in <code>.exe</code>, <code>.scr</code>, <code>.doc</code>, or <code>.jar</code> are blocked.</p></section>
        <section class="tool-section"><h2>Upload from a URL</h2><ol><li>Choose <strong>Upload via URL</strong>.</li><li>Paste a direct HTTP or HTTPS link to a file.</li><li>Choose <strong>Upload</strong> and wait while the server fetches it.</li></ol><p>The source must allow the server to fetch the file without a login. URL uploads are limited to ${formatBytes(MAX_FILE_BYTES)} and share the blocked-file rules with device uploads.</p></section>
        <section class="tool-section"><h2>Create a temporary link</h2><p>Use <a href="/litterbox.php">Temporary uploads</a> to choose automatic removal after 1, 12, 24, or 72 hours. The link works until the expiry; anyone who has it can access the file during that time.</p></section>
        <section class="tool-section"><h2>Keep files in a library</h2><p>Create an account and sign in before uploading. Your files appear in <a href="/user/index.php">My files</a>, where you can search, open, copy, and delete files you own. Use <a href="/user/albums.php">Albums</a> to gather selected files on one public page.</p><p>Signed-out uploads are not attached to your library and cannot currently be deleted through the website.</p></section>
        <section class="tool-section" id="api-tools"><h2>Upload from ShareX, scripts, or the command line</h2><p>Create a personal API token and send it as <code>Authorization: Bearer …</code> (or <code>X-API-Key</code>) to the Mew Pocket <code>/user/api.php</code> endpoint. Tokens can upload, delete, and manage albums for your account, and you can revoke one at any time without changing your password.</p><div id="api-token-tools" class="token-tools" data-state="loading"><p class="muted">Loading API token options…</p></div></section>
        <section class="tool-section"><h2>Understand the limits</h2><p>This is a simple link-based file host. It does not add passwords to links, scan files for malware, edit media, or guarantee long-term availability. Do not use it for confidential material or as your only backup.</p><p>For details, read the <a href="/faq.php">FAQ</a> and <a href="/legal.php">Terms and privacy notes</a>.</p></section>`
    },
    legal: {
      title: 'Terms and privacy', eyebrow: 'SERVICE INFORMATION',
      intro: 'What this version stores, how sharing works, and what to consider before uploading.',
      body: `<p class="policy-note"><strong>About this page.</strong> This page describes the current service behavior. The site operator should review and adapt it for their jurisdiction, hosting setup, and actual retention practices before offering the service publicly.</p>
        <p class="policy-note"><strong>Experimental storage.</strong> File bytes are stored on managed cloud storage and delivered through signed links. Local disk is transient staging only. Availability is best-effort, and this service is not a backup or a private vault.</p>
        <section class="policy-section"><h2>Using the service</h2><p>Only upload files you have the right to store and share. Do not use this service to distribute unlawful material, malware, files that violate another person’s rights, or content intended to harm others. The operator may disable access to the service or remove material where required to protect users, rights holders, or the service.</p><p>You are responsible for the files you upload and for choosing who receives their links. A successful upload does not establish that you have permission to distribute the file.</p></section>
        <section class="policy-section"><h2>Links and public access</h2><p>A direct file link is a bearer link: anyone who obtains it can open the file. Links have no password or viewer-specific access control. The service does not provide a public file-search page, but that is not a confidentiality guarantee. Do not upload confidential, sensitive, or irreplaceable material.</p><p>Album pages are also available to anyone with the album URL. Adding a file to an album makes it part of that page until you change or remove it.</p></section>
        <section class="policy-section"><h2>Storage, expiry, and deletion</h2><p>Regular uploads do not have an automatic expiry in this version. Signed-in users can delete files attached to their account from My files. A file uploaded while signed out is not attached to an owner and cannot currently be deleted through the website.</p><p>Temporary uploads are removed after the selected 1, 12, 24, or 72 hour period. The link remains accessible while the file is present. Temporary expiry is not an access restriction.</p><p>The operator controls the server and its backups. Removing an item from the live service does not describe how long copies may remain in external backups or infrastructure managed by the operator.</p></section>
        <section class="policy-section"><h2>Information stored by the application</h2><ul><li><strong>Accounts:</strong> username, email address, password hash, account identifier, and account creation time.</li><li><strong>Sessions:</strong> a session token and expiry. The app uses a session cookie and a separate account identifier cookie to associate uploads with a signed-in account.</li><li><strong>Files:</strong> stored file bytes, original filename, content type, size, upload time, optional account owner, and optional expiry.</li><li><strong>Albums:</strong> title, description, owner, creation time, and the files included in the album.</li><li><strong>Contact messages:</strong> name, optional email address, message text, and submission time. Messages are recorded in the application database; this build does not send them by email.</li></ul><p>When you submit a URL, the server requests that address and stores the returned file. The remote site and the server operator may process ordinary connection metadata as part of that request.</p></section>
        <section class="policy-section"><h2>Cookies and security</h2><p>The app uses cookies to keep signed-in sessions working and to associate uploads with an account. Passwords are stored as password hashes rather than readable passwords. This does not make shared file links private or guarantee that the service is secure against every threat.</p><p>Files are served to anyone with their link. This is not a malware scanner, private vault, backup guarantee, or encrypted end-to-end file transfer system. Use a service designed for your security needs when those protections are required.</p></section>
        <section class="policy-section"><h2>File limits and availability</h2><p>Small files upload without an account; larger files require one and are subject to the limit shown on the upload page. The application blocks <code>.exe</code>, <code>.scr</code>, <code>.doc</code>, and <code>.jar</code> files. The service may be unavailable, links may stop working, and files may be removed or become unavailable. Keep a separate copy of important files.</p></section>
        <section class="policy-section" id="artwork"><h2>Corner artwork</h2>
          <p>The default rotation combines the Classic and Plum &amp; Kasuga collections. Plum, the top-left character in Plum &amp; Kasuga, was created for Mew Pocket using AI. That collection's bottom-right illustrations are by <a href="https://en.wikipedia.org/wiki/User:Kasuga">Kasuga</a> via Wikimedia Commons.</p>
          <ul><li><a href="https://commons.wikimedia.org/wiki/File:Adult_Wikipe-tan.png">Adult Wikipe-tan</a>,
          <a href="https://commons.wikimedia.org/wiki/File:Adult_Commons-tan.png">Adult Commons-tan</a> and
          <a href="https://commons.wikimedia.org/wiki/File:Adult_Commons-tan_with_a_camera.png">Adult Commons-tan with a camera</a>
          (<a href="https://creativecommons.org/licenses/by-sa/3.0/">CC BY-SA 3.0</a>).</li>
          <li><a href="https://commons.wikimedia.org/wiki/File:Adult_Quote-tan.png">Adult Quote-tan</a>
          (<a href="https://creativecommons.org/licenses/by-sa/4.0/">CC BY-SA 4.0</a>).</li></ul></section>
        <section class="policy-section"><h2>Contact and requests</h2><p>Use the <a href="/contact.php">contact form</a> to send a question or report a file. Messages are recorded locally for the site operator; email is optional and no automatic email reply is sent. Include the relevant file link when reporting an issue, but do not include passwords or private credentials.</p></section>`
    },
    contact: {
      title: 'Contact the site operator', eyebrow: 'QUESTIONS & REPORTS',
      intro: 'Ask for help, report a broken link, or flag a file. Include enough detail to identify the issue.',
      body: `<div class="contact-notice"><h2>Before you send</h2><p>This form stores your message in the site database for the operator to review. It does not send an email automatically. Add an email address only if you want the operator to be able to reply. Never include your password or other login credentials.</p><details class="contact-tips"><summary>Reporting a file or album?</summary><p>Include the file or album URL and explain the issue. Do not attach private files to the message.</p></details></div><form class="contact-form" id="contact-form"><div class="field-group"><label class="field-label" for="contact-name">Your name</label><input class="field" id="contact-name" name="sendername" autocomplete="name" maxlength="100" required></div><div class="field-group"><label class="field-label" for="contact-email">Reply email <span class="muted">(optional)</span></label><input class="field" id="contact-email" name="email" type="email" autocomplete="email" maxlength="200" aria-describedby="contact-email-hint"><small class="field-hint" id="contact-email-hint">Only include this if you want a reply.</small></div><div class="field-group"><label class="field-label" for="contact-message">Message</label><textarea class="field field-textarea" id="contact-message" name="message" maxlength="5000" aria-describedby="contact-message-hint" required></textarea><small class="field-hint" id="contact-message-hint">Do not include passwords, payment details, or private files.</small></div><div id="contact-status" class="upload-status" role="status" aria-live="polite"></div><div class="field-group"><div class="cf-turnstile" data-sitekey="0x4AAAAAAGdDGzYgTxX7BJ5Y" data-theme="auto" data-action="contact"></div></div><button class="button button-dark" type="submit">Save message ${icon('send', true)}</button></form>`
    },
  };



  function renderStaticPage(data) {
    return `<div class="legacy-page">${header()}<main id="main" class="legacy-content"><section class="content-heading"><span class="eyebrow">${data.eyebrow}</span><h1 class="legacy-page-title">${data.title}</h1><p class="legacy-page-subtitle">${data.intro}</p></section><section class="page-content">${data.body}</section></main>${footer()}</div>`;
  }

  function authMarkup(mode) {
    if (mode === 'forgot') return `<div class="legacy-page">${header()}<main id="main" class="legacy-content auth-layout auth-layout-reset"><section class="auth-copy"><span class="eyebrow">ACCOUNT HELP</span><h1 class="legacy-page-title">Can’t sign in?</h1><p class="legacy-page-subtitle">Password reset is not available in this version.</p></section><section class="classic-form-panel reset-help"><p>For account safety, this site does not change passwords or email reset links from this page.</p><p>Use the <a href="/contact.php">contact form</a> to ask the site operator for help. Messages are saved for review and are not emailed automatically.</p><a class="classic-submit reset-contact" href="/contact.php">Contact the site operator</a><a class="auth-switch" href="/user/login.php">Back to sign in</a></section></main>${footer()}</div>`;
    const isRegister = mode === 'register';
    const data = isRegister
      ? {
        title: 'One home for<br><span class="auth-title-accent">the files you share.</span>',
        intro: 'Create an account to keep uploads organized and gather selected files into shareable albums.',
        formTitle: 'Create your account',
        formIntro: 'A few details and your library is ready.',
        fields: `<label for="username">Username</label><input class="field" id="username" name="username" autocomplete="username" minlength="3" maxlength="25" pattern="[A-Za-z0-9_]{3,25}" aria-describedby="username-hint" required><small class="field-hint" id="username-hint">3–25 letters, numbers, or underscores.</small><label for="email">Email address</label><input class="field" id="email" name="email" type="email" autocomplete="email" maxlength="254" required><label for="password">Password</label><input class="field" id="password" name="password" type="password" autocomplete="new-password" minlength="8" aria-describedby="password-hint" required><small class="field-hint" id="password-hint">At least 8 characters.</small>`,
        submit: 'Create account',
        footer: `<span class="auth-switch-copy">Already have an account? <a href="/user/login.php">Sign in</a></span>`,
      }
      : {
        title: 'Your files,<br><span class="auth-title-accent">all in one place.</span>',
        intro: 'Sign in to find your uploads, keep links tidy, and manage your albums.',
        formTitle: 'Welcome back',
        formIntro: 'Sign in to continue to your library.',
        fields: `<label for="username">Username or email</label><input class="field" id="username" name="username" autocomplete="username" required><label for="password">Password</label><input class="field" id="password" name="password" type="password" autocomplete="current-password" required>`,
        submit: 'Sign in',
        footer: `<span class="auth-switch-copy">Need an account? <a href="/user/register.php">Create one</a></span><a class="auth-recovery" href="/user/forgotpassword.php">Can’t sign in?</a>`,
      };
    const benefits = [
      ['folder', 'Keep uploads together', 'Find and manage files you add while signed in.'],
      ['album', 'Share a whole collection', 'Group selected files into one album link.'],
      ['shield', 'Stay in control', 'Search, copy, or remove your own uploads.'],
    ].map(([symbol, title, description]) => `<li><span class="auth-benefit-icon">${icon(symbol, true)}</span><span><strong>${title}</strong><small>${description}</small></span></li>`).join('');
    return `<div class="legacy-page">${header()}<main id="main" class="legacy-content auth-layout"><section class="auth-copy"><span class="eyebrow">${isRegister ? 'A LITTLE MORE ORGANIZED' : 'WELCOME BACK'}</span><h1 class="legacy-page-title">${data.title}</h1><p class="legacy-page-subtitle">${data.intro}</p><ul class="auth-benefits">${benefits}</ul><p class="auth-privacy-note">${icon('lock', true)} Shared files are available to anyone with their link.</p></section><form class="auth-card classic-form-panel" id="auth-form" data-mode="${mode}"><div class="auth-form-heading"><span class="auth-form-icon">${icon(isRegister ? 'spark' : 'cat', true)}</span><span><strong>${data.formTitle}</strong><small>${data.formIntro}</small></span></div><div class="auth-fields">${data.fields}</div><div class="auth-error" id="auth-error" role="alert" aria-live="polite"></div><button class="classic-submit" type="submit">${data.submit} ${icon('arrow', true)}</button><p class="auth-switch">${data.footer}</p></form></main>${footer()}</div>`;
  }

  function renderSettings() {
    const content = `<section class="page-intro"><div><span class="eyebrow">YOUR ACCOUNT</span><h1>Settings</h1><p>View your account userhash and manage personal API tokens for ShareX or scripts.</p></div></section>
      <section class="library-card settings-card">
        <div class="library-head"><div><h2>Account userhash</h2><p>Your userhash is generated automatically when you create an account. Use it with legacy tools that expect a <code>userhash</code> field.</p></div></div>
        <div class="token-card" id="userhash-panel">
          <div class="token-value-row">
            <code id="userhash-value">Loading…</code>
            <button class="button button-quiet" type="button" id="userhash-toggle" disabled>Show</button>
            <button class="button button-dark" type="button" id="userhash-copy" disabled>Copy</button>
          </div>
          <small class="field-hint">Treat your userhash like a password: anyone with it can upload to or delete files in your account. For ShareX and scripts, prefer a revocable API token below.</small>
        </div>
      </section>
      <section class="library-card settings-card" id="api-tools">
        <div class="library-head"><div><h2>ShareX &amp; API tokens</h2><p>Create a revocable token and send it as <code>Authorization: Bearer …</code> (or <code>X-API-Key</code>) to <code>/user/api.php</code>.</p></div></div>
        <div id="api-token-tools" class="token-tools" data-state="loading"><p class="muted">Loading API token options…</p></div>
      </section>
      <section class="library-card settings-card" id="delete-account-card">
        <div class="library-head"><div><h2>Delete account</h2><p>This removes your account and all of its files, albums, sessions, and tokens. This cannot be undone.</p></div></div>
        <div class="field-group">
          <label class="field-label" for="delete-account-password">Password</label>
          <input class="field" id="delete-account-password" type="password" autocomplete="current-password" placeholder="Enter your password to confirm">
        </div>
        <button class="button button-danger" type="button" id="delete-account-button">Delete my account</button>
      </section>`;
    return shell('settings', content);
  }

  async function initSettings() {
    signOut($('[data-logout]'));
    try {
      const data = await getDashboard();
      if (!data) return;
      $('[data-username]').textContent = data.user.username;
      $('[data-avatar]').textContent = data.user.username.slice(0, 1).toUpperCase();
      const hashValue = $('#userhash-value');
      const toggleBtn = $('#userhash-toggle');
      const copyBtn = $('#userhash-copy');
      const userhash = data.user.userhash || getCookie('userhash') || '';
      let revealed = false;
      const masked = hash => (hash ? `${hash.slice(0, 6)}${'•'.repeat(Math.max(8, hash.length - 10))}${hash.slice(-4)}` : 'Not available');
      if (hashValue) {
        hashValue.textContent = userhash ? masked(userhash) : 'Not available';
        if (userhash && toggleBtn && copyBtn) {
          toggleBtn.disabled = false;
          copyBtn.disabled = false;
          toggleBtn.addEventListener('click', () => {
            revealed = !revealed;
            hashValue.textContent = revealed ? userhash : masked(userhash);
            toggleBtn.textContent = revealed ? 'Hide' : 'Show';
          });
          copyBtn.addEventListener('click', async () => {
            try {
              await navigator.clipboard.writeText(userhash);
              toast('Userhash copied.');
              const old = copyBtn.textContent;
              copyBtn.textContent = 'Copied';
              setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = old; }, 1400);
            } catch {
              toast('Could not copy automatically — click Show and copy it manually.', 'error');
            }
          });
        }
      }
      const deleteButton = $('#delete-account-button');
      const deletePassword = $('#delete-account-password');
      if (deleteButton && deletePassword) {
        deleteButton.onclick = async () => {
          const password = deletePassword.value;
          if (!password) {
            toast('Enter your password to delete your account.', 'error');
            return;
          }
          if (!window.confirm('Delete your account and all of its files? This cannot be undone.')) return;
          deleteButton.disabled = true;
          try {
            const response = await fetch('/user/delete-account.php', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({ password }),
            });
            if (!response.ok) {
              const body = (await response.text()).trim();
              throw new Error(friendlyServerMessage(body, response) || 'Could not delete your account.');
            }
            location.assign('/user/login.php');
          } catch (error) {
            deleteButton.disabled = false;
            toast(messageForError(error, 'Could not delete your account.'), 'error');
          }
        };
      }
      initToolsPage();
    } catch (error) {
      const panel = $('#userhash-panel');
      if (panel) panel.innerHTML = `<p class="muted">${esc(messageForError(error, 'Could not load account settings.'))}</p>`;
    }
  }

  function renderLibrary() {
    const content = `<section class="page-intro"><div><span class="eyebrow">YOUR ACCOUNT</span><h1>My files</h1><p>Files uploaded while you were signed in. Signed-out uploads do not appear here.</p></div><button class="button button-primary" type="button" data-open-library-upload aria-expanded="false" aria-controls="library-upload-panel">${icon('upload', true)} Upload a file</button></section><section class="library-upload-panel" id="library-upload-panel" aria-labelledby="library-upload-title" hidden><div class="library-upload-heading"><div><span class="eyebrow">ADD TO YOUR LIBRARY</span><h2 id="library-upload-title">Upload a file</h2><p>Files uploaded here are saved to your account. Up to ${formatBytes(MAX_UPLOAD_BYTES)} per file.</p></div><button class="button button-quiet button-small" id="library-upload-close" type="button">Close</button></div><label class="library-upload-dropzone" id="library-upload-dropzone" for="library-file-input"><input class="library-upload-input" id="library-file-input" type="file" multiple aria-describedby="library-upload-hint"><span class="library-upload-prompt">${icon('upload', true)} Choose a file or drop it here</span><span class="field-hint" id="library-upload-hint">The file will be added to your account library.</span><span class="library-upload-filename" id="library-upload-filename"></span></label><div class="upload-status" id="library-upload-status" role="status" aria-live="polite"></div><div class="progress-track" id="library-upload-progress" role="progressbar" aria-label="Upload progress" aria-valuemin="0" aria-valuemax="100" hidden><span id="library-upload-progress-bar"></span></div><div id="library-upload-result"></div></section><section class="metric-row" id="metrics"><div class="metric-card"><div class="metric-label">Files</div><div class="metric-value" id="file-count">—</div><div class="metric-foot" id="file-storage">Available in your library</div></div><div class="metric-card"><div class="metric-label">Albums</div><div class="metric-value" id="album-count">—</div><div class="metric-foot"><a href="/user/albums.php">View albums</a></div></div><div class="metric-card"><div class="metric-label">Sharing reminder</div><div class="metric-value metric-note">${icon('shield', true)} Link access</div><div class="metric-foot">Anyone with a link can open that file</div></div></section><section class="library-card"><div class="library-head"><div><h2>Your uploads</h2><p>Search, open, copy, or remove a file you own.</p></div><label class="search-label" for="file-search">Find a file<input class="search-box" id="file-search" type="search" placeholder="Search filenames" autocomplete="off"></label></div><div class="bulk-bar" id="file-bulk-bar" role="region" aria-label="Bulk file actions" hidden><label class="bulk-check"><input type="checkbox" id="file-select-all"><span>Select all</span></label><span class="bulk-count" id="file-selected-count" aria-live="polite">0 selected</span><button class="bulk-clear" id="file-bulk-clear" type="button" disabled>Deselect all</button><button class="bulk-delete" id="file-bulk-delete" type="button" disabled>Delete selected</button></div><div class="table-labels" id="file-table-head" hidden><span class="select-cell" aria-hidden="true"></span><span>File</span><span>Size</span><span>Added</span><span class="actions-label">Actions</span></div><div class="file-list" id="file-list" aria-live="polite"><div class="loading-state" role="status">Loading your files…</div></div><p class="search-empty" id="file-search-empty" hidden>No files match that search. Try another filename.</p><nav class="file-pagination" id="file-pagination" aria-label="Files pagination" hidden></nav></section>`;
    return shell('library', content);
  }

  function renderAlbums() {
    const content = `<section class="page-intro"><div><span class="eyebrow">YOUR ACCOUNT</span><h1>Albums</h1><p>Group files you own into one shareable page. Anyone with its link can view it.</p></div><a class="button button-quiet" href="/user/index.php">My files</a></section><section class="library-card"><div class="library-head"><div><h2>Your albums</h2><p>Each album has a title, an optional note, and selected files.</p></div><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;"><input class="search-box" id="albums-list-search" type="search" placeholder="Search albums…" autocomplete="off" aria-label="Search albums"><button class="button button-dark button-small" id="new-album" aria-expanded="false" aria-controls="album-form-wrap">${icon('album', true)} New album</button></div></div><div class="bulk-bar" id="album-bulk-bar" role="region" aria-label="Bulk album actions" hidden><label class="bulk-check"><input type="checkbox" id="album-select-all"><span>Select all</span></label><span class="bulk-count" id="album-selected-count" aria-live="polite">0 selected</span><button class="bulk-clear" id="album-bulk-clear" type="button" disabled>Deselect all</button><button class="bulk-delete" id="album-bulk-delete" type="button" disabled>Delete selected</button></div><div class="album-grid" id="album-grid" aria-live="polite"><div class="loading-state" role="status">Loading your albums…</div></div></section><section class="library-card album-form-card" id="album-form-wrap" hidden><div class="library-head"><div><h2 id="album-form-title">Create an album</h2><p>Give it a title, then upload new files and/or select existing files from your library.</p></div></div><form class="album-form" id="album-form"><div class="field-group"><label class="field-label" for="album-title">Album title</label><input class="field" id="album-title" name="title" maxlength="200" required></div><div class="field-group"><label class="field-label" for="album-desc">Description <span class="muted">(optional)</span></label><textarea class="field field-textarea" id="album-desc" name="desc" maxlength="2000" rows="3"></textarea><small class="field-hint">Up to 2,000 characters.</small></div><div class="field-group"><label class="field-label" for="album-upload-input">Upload new files <span class="muted">(optional)</span></label><input class="field" id="album-upload-input" type="file" multiple><small class="field-hint" id="album-upload-status">Selected files will be uploaded and added directly to this album.</small></div><fieldset id="album-files" class="album-file-picker" tabindex="-1" aria-describedby="album-error"><legend class="field-label">Or choose existing files</legend><div class="loading-state" role="status">Loading your files…</div></fieldset><div id="album-error" class="auth-error" role="alert" aria-live="polite"></div><div class="album-form-actions"><button class="button button-dark" type="submit">Create album ${icon('arrow', true)}</button><button class="button button-quiet" id="cancel-album" type="button">Cancel</button></div></form></section>`;
    return shell('albums', content, 'Albums');
  }

  function fileSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / 1048576).toFixed(1)} MB`;
  }
  function signOut(button) {
    if (!button) return;
    button.onclick = async () => {
      button.disabled = true;
      try {
        const response = await fetch('/user/logout.php', { credentials: 'same-origin' });
        if (!response.ok) {
          const body = (await response.text()).trim();
          throw new Error(friendlyServerMessage(body, response) || 'Could not sign out. Please try again.');
        }
        try { sessionStorage.removeItem('mewpocket.links.member'); } catch {}
        location.assign('/user/login.php');
      } catch (error) {
        button.disabled = false;
        toast(messageForError(error, 'Could not sign out. Please try again.'), 'error');
      }
    };
  }
  function dateShort(value) { return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(Number(value))); }
  function fileKind(file) { return file.mime?.startsWith('image/') ? 'image' : 'file'; }
  function mediaKind(file) {
    const name = String((file && (file.originalName || file.name)) || '').toLowerCase();
    const mime = String((file && file.mime) || '').toLowerCase();
    // HEIC/HEIF cannot be decoded by Chrome/Discord desktop; don't render a broken <img>.
    if (/\.(heic|heif)$/.test(name) || mime.includes('heic') || mime.includes('heif')) return 'file';
    if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/.test(name)) return 'image';
    if (mime.startsWith('video/') || /\.(mp4|webm|mov|m4v)$/.test(name)) return 'video';
    return 'file';
  }
  // Which rendition should the player start with? A phone on 3G cannot fill a
  // 1080p pipeline, and the quality menu still lets the viewer override. Order
  // by distance to a target height derived from the connection and the display.
  // Only offered when the configured buckets disagree (one public, one
  // private): with a uniform fleet there is nothing to choose.
  function visibilitySelectMarkup() {
    if (!LARGE_UPLOADS || VISIBILITY_OPTIONS.length < 2) return '';
    const options = VISIBILITY_OPTIONS
      .map(value => `<option value="${esc(value)}"${value === DEFAULT_VISIBILITY ? ' selected' : ''}>${value === 'private' ? 'Private bucket' : 'Public bucket'}</option>`)
      .join('');
    return `<div class="classic-expiry"><label for="storage-visibility">Large-file storage</label><select id="storage-visibility" class="select-small">${options}</select><small class="field-hint">Files over ${formatBytes(MAX_FILE_BYTES)} are stored in this bucket. Smaller files use standard storage automatically.</small></div>`;
  }
  function chosenVisibility() {
    const select = $('#storage-visibility');
    return select ? select.value : null;
  }

  function preferredRenditions(list) {
    if (!Array.isArray(list) || list.length < 2) return list || [];
    const conn = navigator.connection || {};
    const type = String(conn.effectiveType || '');
    const screenHeight = (window.innerHeight || 0) * (window.devicePixelRatio || 1);
    let target;
    if (conn.saveData || type === 'slow-2g' || type === '2g') target = 360;
    else if (type === '3g') target = 720;
    else target = screenHeight >= 1600 ? 1440 : screenHeight >= 900 ? 1080 : 720;
    return [...list].sort((a, b) => {
      const da = Math.abs((Number(a.height) || 0) - target);
      const db = Math.abs((Number(b.height) || 0) - target);
      if (da !== db) return da - db;
      return (Number(a.height) || 0) - (Number(b.height) || 0);
    });
  }

  function mediaPreview(file, { controls = false } = {}) {
    const kind = mediaKind(file);
    // Videos read metadata from the byte URL (versioned), images from the share
    // URL. Both are the same object; only the query differs.
    const url = esc((kind === 'video' ? (file && (file.streamUrl || file.url)) : (file && file.url)) || '');
    if (!url) return '';
    if (kind === 'image') return `<img class="previewimg" src="${url}" alt="${esc(file.originalName || file.name || '')}" loading="lazy" decoding="async">`;
    if (kind === 'video') return `<video class="previewimg" data-lazy-video="${url}" preload="none"${controls ? ' controls' : ' muted playsinline'}></video>`;
    return '';
  }
  function formatDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, '0')}`;
  }
  // Fit each album card's media box to the media's real aspect ratio
  // (clamped so extreme portraits/ultrawides stay row-friendly), instead of
  // forcing everything into a 16:9 letterbox.
  function fitCardMedia(root) {
    (root || document).querySelectorAll('.album-file').forEach(card => {
      const media = card.querySelector('video, img');
      if (!media) return;
      const apply = () => {
        const w = media.tagName === 'VIDEO' ? media.videoWidth : media.naturalWidth;
        const h = media.tagName === 'VIDEO' ? media.videoHeight : media.naturalHeight;
        if (!w || !h) return;
        const ratio = Math.min(21 / 9, Math.max(0.75, w / h));
        media.style.aspectRatio = `${ratio}`;
        const wrap = media.closest('.plyr');
        if (wrap) wrap.style.aspectRatio = `${ratio}`;
      };
      if (media.tagName === 'VIDEO') {
        if (media.readyState >= 1) apply();
        else media.addEventListener('loadedmetadata', apply, { once: true });
      } else if (media.complete && media.naturalWidth) apply();
      else media.addEventListener('load', apply, { once: true });
    });
  }
  // Player wiring lives in player-init.js — the one shared implementation used
  // by the album grid, the dashboard modal and the /files/<name> watch page.
  // This used to be a second, drifted copy (different control bar per surface),
  // which is why the same video looked like two different players.
  function initVideoPlayers(root) {
    if (window.MewPlayer) {
      window.MewPlayer.scan(root || document);
      return;
    }
    // player-init.js missing or blocked: the markup keeps its native controls,
    // so the video still plays. Never build a second, different control bar.
  }
  // ------------------------- media warm-up -----------------------------
  // The edge Worker caches chunks for everyone; the service worker caches the
  // media for this browser. Both start before the click: hovering, focusing or
  // scrolling a play control into view is a strong enough signal to begin
  // fetching, so the play itself finds bytes already in flight (or on disk).
  // HLS items prefetch their stream variant instead of the progressive file,
  // since that is what the player will actually request.
  const prefetchedMedia = new Set();
  const queuedPrefetches = [];
  let prefetchFlushReady = false;

  function prefetchWanted() {
    try {
      const connection = navigator.connection;
      if (connection && connection.saveData) return false;
    } catch { /* unsupported */ }
    return true;
  }
  // A message posted before the worker controls this page is lost. Hold the
  // requests until it does, then flush them, so the first page view warms the
  // cache instead of only the second one after a reload.
  function postPrefetch(message) {
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage(message);
        return true;
      }
    } catch { /* fall through to the queue */ }
    return false;
  }
  function flushPrefetchQueue() {
    while (queuedPrefetches.length && postPrefetch(queuedPrefetches[0])) queuedPrefetches.shift();
  }
  function prefetchMedia(url, hlsUrl) {
    const progressive = url || '';
    const target = hlsUrl || progressive;
    if (!target || !prefetchWanted()) return false;
    // Key on the progressive file: one file, one prefetch, whichever URL the
    // player will eventually use. The HLS message carries the progressive
    // fallback so a missing playlist (404) still warms the 4 MiB chunks.
    const key = progressive || `hls:${target}`;
    if (prefetchedMedia.has(key)) return false;
    prefetchedMedia.add(key);
    const message = hlsUrl
      ? { type: 'mewpocket-prefetch-hls', url: hlsUrl, fallback: progressive }
      : { type: 'mewpocket-prefetch', url: target };
    if (postPrefetch(message)) return true;
    if (!('serviceWorker' in navigator)) return false;
    if (queuedPrefetches.length < 32) queuedPrefetches.push(message);
    if (!prefetchFlushReady) {
      prefetchFlushReady = true;
      try {
        navigator.serviceWorker.addEventListener('controllerchange', flushPrefetchQueue);
        navigator.serviceWorker.ready.then(flushPrefetchQueue).catch(() => {});
      } catch { /* unsupported */ }
    }
    return true;
  }
  function prefetchTarget(target) {
    if (!target) return false;
    // The play control, preview <video> and its wrapping card can each carry
    // part of the media identity, so collect both URLs before choosing.
    // `data-prefetch*` is the non-player hook: album cards use it to warm the
    // stream while staying a plain link to the watch page.
    const holder = (target.closest && target.closest('[data-hls], [data-play], [data-prefetch], [data-prefetch-hls]')) || target;
    const hls = target.getAttribute('data-hls') || target.getAttribute('data-prefetch-hls')
      || holder.getAttribute('data-hls') || holder.getAttribute('data-prefetch-hls') || '';
    const progressive = target.getAttribute('data-play')
      || target.getAttribute('data-prefetch')
      || target.getAttribute('src')
      || target.querySelector?.('source')?.getAttribute('src')
      || holder.getAttribute('data-play')
      || holder.getAttribute('data-prefetch')
      || '';
    if (hls) return prefetchMedia(progressive, hls);
    return prefetchMedia(progressive);
  }
  function registerMediaWorker() {
    if (!('serviceWorker' in navigator)) return;
    try { navigator.serviceWorker.register('/sw', { scope: '/' }).catch(() => {}); } catch { /* unsupported */ }
  }
  registerMediaWorker();
  ['focusin', 'touchstart'].forEach(type => {
    document.addEventListener(type, event => {
      const target = event.target && event.target.closest && event.target.closest('[data-play], [data-prefetch], video[data-hls], video');
      if (!target) return;
      prefetchTarget(target);
    }, { passive: true });
  });
  // A mouse sweeping down a list crosses many cards; wait briefly so only the
  // one the visitor actually rests on starts a download.
  let hoverTimer = 0;
  document.addEventListener('pointerover', event => {
    const target = event.target && event.target.closest && event.target.closest('[data-play], [data-prefetch], video[data-hls], video');
    if (!target) return;
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => prefetchTarget(target), 120);
  }, { passive: true });
  // Phones have no hover, so a tap alone reaches the network too late. Warm a
  // couple of the first cards that scroll into view (skipped on save-data and
  // 2G), then stop so a wall of videos never saturates the connection.
  const AUTO_PREFETCH_LIMIT = 3;
  let autoPrefetched = 0;
  if ('IntersectionObserver' in window) {
    const slowConnection = () => {
      try {
        const connection = navigator.connection;
        return Boolean(connection && /^(slow-)?2g$/.test(connection.effectiveType || ''));
      } catch { return false; }
    };
    const seenTargets = new WeakSet();
    let mediaObserver = null;
    const observeMediaTargets = root => {
      if (!mediaObserver || !root || !root.querySelectorAll) return;
      root.querySelectorAll('video[data-hls], video[src], [data-play], [data-prefetch]').forEach(target => {
        if (seenTargets.has(target)) return;
        seenTargets.add(target);
        mediaObserver.observe(target);
      });
    };
    mediaObserver = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if (!entry.isIntersecting) return;
        mediaObserver.unobserve(entry.target);
        if (autoPrefetched >= AUTO_PREFETCH_LIMIT || slowConnection()) return;
        if (prefetchTarget(entry.target)) autoPrefetched += 1;
      });
    }, { rootMargin: '400px 0px' });
    observeMediaTargets(document);
    // Lists re-render as filters and uploads change; watch for new cards.
    let scanQueued = false;
    const queueScan = () => {
      if (scanQueued) return;
      scanQueued = true;
      setTimeout(() => { scanQueued = false; observeMediaTargets(document); }, 150);
    };
    try {
      new MutationObserver(queueScan)
        .observe(document.documentElement, { childList: true, subtree: true });
    } catch { /* unsupported */ }
  }

  let mediaModalState = null;
  function openMediaPlayer(url, title, opener, file) {
    // Always open public videos inside their standalone watch page so every
    // surface uses the exact same cinema player experience.
    if (file && file.name && !String(location.pathname || '').startsWith('/files/')) {
      window.location.href = `/files/${encodeURIComponent(file.name)}`;
      return;
    }
    closeMediaPlayer();
    const wrap = document.createElement('div');
    wrap.className = 'media-modal';
    const modalSources = Array.isArray(file?.renditions) && file.renditions.length > 1
      ? preferredRenditions(file.renditions).map(r => `<source src="${esc(r.url)}" type="video/mp4" size="${r.height}">`).join('')
      : `<source src="${esc(url)}" type="video/mp4">`;
    const modalVideo = file?.hlsUrl
      ? `<video class="plyr-player" controls playsinline preload="auto" data-hls="${esc(file.hlsUrl)}" data-mwp-file="${esc(file.name || '')}">${modalSources}</video>`
      : (Array.isArray(file?.renditions) && file.renditions.length > 1
        ? `<video class="plyr-player" controls playsinline preload="auto" data-mwp-file="${esc(file.name || '')}">${modalSources}</video>`
        : `<video class="plyr-player" controls playsinline preload="auto" data-mwp-file="${esc(file?.name || '')}" src="${esc(url)}"></video>`);
    wrap.innerHTML = `<div class="media-modal-backdrop" data-close></div><figure class="media-modal-box" role="dialog" aria-modal="true" aria-label="${esc(title || 'Video player')}">${modalVideo}<figcaption><span>${esc(title || '')}</span><button type="button" class="icon-button" data-close aria-label="Close player">${icon('x', true)}</button></figcaption></figure>`;
    document.body.appendChild(wrap);
    // Any player already running behind the modal (an album card, a row
    // preview) keeps its audio going unless it is paused explicitly.
    document.querySelectorAll('video').forEach(other => {
      if (other === wrap.querySelector('video')) return;
      try { if (!other.paused) other.pause(); } catch { /* detached */ }
    });
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    // A modal dialog must make the page behind it unreachable to keyboard and
    // assistive technology, not just look dimmed. Remember prior state and
    // restore it on close.
    const background = Array.from(document.body.children)
      .filter(el => el !== wrap)
      .map(el => ({ el, inert: el.inert }));
    background.forEach(({ el }) => { el.inert = true; });
    const video = wrap.querySelector('video');
    initVideoPlayers(wrap);
    mediaModalState = { wrap, video, opener: opener || null, previousOverflow, background };
    wrap.addEventListener('click', event => {
      if (event.target.closest('[data-close]')) closeMediaPlayer();
    });
    // The first [data-close] in the modal is the backdrop, which is not
    // focusable, so focus() silently did nothing and left focus behind the
    // dialog. Target the close button instead.
    const closeButton = wrap.querySelector('button[data-close]');
    if (closeButton) closeButton.focus();
    if (video) {
      const started = video.play();
      if (started && typeof started.catch === 'function') started.catch(() => {});
    }
  }
  function closeMediaPlayer() {
    if (!mediaModalState) return;
    const { wrap, video, opener, previousOverflow, background } = mediaModalState;
    mediaModalState = null;
    if (video && window.MewPlayer && window.MewPlayer.destroy) window.MewPlayer.destroy(video);
    else {
      try { if (video && video.plyr) video.plyr.destroy(); } catch { /* already gone */ }
      try { if (video && video._mwpHls) video._mwpHls.destroy(); } catch { /* already gone */ }
      if (video) {
        try {
          video.pause();
          video.removeAttribute('src');
          video.querySelectorAll('source').forEach(node => node.remove());
          video.load();
        } catch { /* already gone */ }
      }
    }
    wrap.remove();
    document.body.style.overflow = previousOverflow || '';
    // Restore the background before moving focus back into it. An inert
    // ancestor cannot receive focus, so the order matters.
    (background || []).forEach(({ el, inert }) => { el.inert = inert; });
    if (opener && opener.isConnected) opener.focus();
  }
  document.addEventListener('keydown', event => {
    if (!mediaModalState) return;
    if (event.key === 'Escape') {
      // In fullscreen the browser consumes the first Escape to leave it; closing
      // the dialog on the same key press would tear the player down mid-exit.
      if (document.fullscreenElement || document.webkitFullscreenElement) return;
      closeMediaPlayer();
      return;
    }
    if (event.key !== 'Tab') return;
    // Keep Tab/Shift+Tab inside the dialog; without this the focus ring walks
    // onto inert background content that screen readers can no longer see.
    const focusable = Array.from(mediaModalState.wrap.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), video[controls], [tabindex]:not([tabindex="-1"])'
    )).filter(el => !el.hidden && el.getClientRects().length > 0);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (!mediaModalState.wrap.contains(active)) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  });
  function embedHint(file) {
    const name = String((file && (file.name || file.originalName)) || '').toLowerCase();
    return /\.(mov|heic|heif)$/.test(name)
      ? ' Note: QuickTime/HEIC files may not play inline in Discord or Chrome — MP4/JPG embeds best.'
      : '';
  }
  async function getDashboard(params = {}) {
    // A fresh visitor has no userhash cookie; skip the guaranteed 401 and
    // send them straight to sign-in instead of logging a console error.
    if (!getCookie('userhash')) {
      location.assign('/user/login.php');
      throw new Error('Please sign in.');
    }
    const query = new URLSearchParams();
    if (params.limit) query.set('limit', String(params.limit));
    if (params.offset) query.set('offset', String(params.offset));
    if (params.q) query.set('q', String(params.q));
    if (params.fresh) query.set('fresh', '1');
    const url = '/api/dashboard' + (query.toString() ? `?${query.toString()}` : '');
    const response = await fetch(url, { cache: 'no-store' });
    if (response.status === 401) { location.assign('/user/login.php'); throw new Error('Please sign in.'); }
    if (!response.ok) {
      const body = (await response.text()).trim();
      throw new Error(friendlyServerMessage(body, response) || 'Could not load your files. Please try again.');
    }
    let data;
    try { data = await response.json(); } catch { throw new Error(UNEXPECTED_RESPONSE_MESSAGE); }
    if (data.user?.role === 'admin') {
      const nav = document.querySelector('.account-nav');
      if (nav && !nav.querySelector('[data-admin-link]')) {
        const link = document.createElement('a');
        link.href = '/admin';
        link.dataset.adminLink = 'true';
        link.textContent = 'Admin';
        const logout = nav.querySelector('[data-logout]');
        if (logout) nav.insertBefore(link, logout);
        else nav.appendChild(link);
      }
    }
    return data;
  }
  // What the transcoder is doing with a file, in the words a person needs.
  function processingLabel(state) {
    if (!state) return '';
    const pct = Number.isFinite(state.percent) ? ` ${Math.round(state.percent)}%` : '';
    if (state.phase === 'queued') return 'Waiting to convert';
    if (state.phase === 'download') return `Fetching the original${pct}`;
    if (state.phase === 'probe') return 'Analysing the video';
    if (state.phase === 'remux') return `Repackaging${pct}`;
    if (state.phase === 'encode') return `Converting${pct}`;
    if (state.phase === 'upload') return 'Finishing the converted file';
    if (state.phase === 'done') return 'Ready to play';
    if (state.phase === 'skipped') return 'Ready to play';
    if (state.phase === 'failed') return 'Original kept, conversion failed';
    return '';
  }

  function processingChip(file) {
    const state = file && file.processing;
    let text = processingLabel(state);
    if (!text) {
      const ps = String((file && (file.previewStatus || file.preview_status)) || '').toLowerCase();
      if (ps === 'pending' || ps === 'queued' || ps === 'running') text = 'Processing…';
      else return '';
    }
    // "Ready to play" is a confirmation for the first half minute; after that
    // the row goes back to being an ordinary file.
    const settled = state.phase === 'done' || state.phase === 'skipped';
    if (settled && Number(state.ageMs) > 30 * 1000) return '';
    const busy = state.phase !== 'done' && state.phase !== 'skipped';
    return `<span class="file-status${busy ? ' is-busy' : ''}" data-status="${esc(file.name)}"${busy ? ' role="status"' : ''}>${busy ? '<i class="file-status-dot" aria-hidden="true"></i>' : ''}${esc(text)}</span>`;
  }

  // The library keeps its own copy of the rows, so a status can be refreshed in
  // place instead of re-rendering the list under the pointer.
  let processingPoll = 0;
  let libraryData = null;
  const LIBRARY_PAGE_SIZE = 60;
  let rowMediaObserver = null;

  const LIBRARY_PAGE_SIZES = [12, 24, 48, 96];
  const LIBRARY_PER_PAGE_KEY = 'mwp_files_per_page';
  let libraryPage = 1;
  let libraryPerPage = (() => {
    try {
      const urlPer = parseInt(new URLSearchParams(window.location.search).get('per'), 10);
      if (LIBRARY_PAGE_SIZES.includes(urlPer)) return urlPer;
    } catch { /* ignore */ }
    try {
      const saved = parseInt(localStorage.getItem(LIBRARY_PER_PAGE_KEY), 10);
      if (LIBRARY_PAGE_SIZES.includes(saved)) return saved;
    } catch { /* ignore */ }
    return 24;
  })();
  let libraryGoToPage = null;

  function buildPageNumbers(current, total) {
    if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
    const pages = [1];
    const start = Math.max(2, current - 1);
    const end = Math.min(total - 1, current + 1);
    if (start > 2) pages.push('…');
    for (let p = start; p <= end; p += 1) pages.push(p);
    if (end < total - 1) pages.push('…');
    pages.push(total);
    return pages;
  }

  function syncLibraryUrl(page, per, q) {
    try {
      const url = new URL(window.location.href);
      if (page > 1) url.searchParams.set('page', String(page));
      else url.searchParams.delete('page');
      if (per !== 24) url.searchParams.set('per', String(per));
      else url.searchParams.delete('per');
      if (q) url.searchParams.set('q', q);
      else url.searchParams.delete('q');
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    } catch { /* ignore */ }
  }

  function updateFileMore() {
    const nav = $('#file-pagination');
    if (!nav) return;
    const pag = libraryData && libraryData.pagination ? libraryData.pagination : null;
    const loaded = libraryData && Array.isArray(libraryData.files) ? libraryData.files.length : 0;
    const filtering = Boolean(String(($('#file-search') && $('#file-search').value) || '').trim());
    const total = pag ? Math.max(0, Number(pag.total) || 0) : loaded;
    const limit = pag ? Math.max(1, Number(pag.limit) || libraryPerPage) : libraryPerPage;
    const offset = pag ? Math.max(0, Number(pag.offset) || 0) : 0;
    const totalPages = Math.max(1, pag && Number(pag.totalPages) ? Number(pag.totalPages) : Math.ceil(total / limit));
    const current = Math.max(1, Math.min(totalPages, pag && Number(pag.page) ? Number(pag.page) : Math.floor(offset / limit) + 1));
    libraryPage = current;

    if (!total && !loaded) {
      nav.hidden = true;
      nav.innerHTML = '';
      return;
    }

    const from = loaded ? offset + 1 : 0;
    const to = loaded ? offset + loaded : 0;
    const summary = loaded
      ? `Showing <strong>${from.toLocaleString()}–${to.toLocaleString()}</strong> of <strong>${total.toLocaleString()}</strong>${filtering ? ' matching' : ''} file${total === 1 ? '' : 's'}`
      : (filtering ? 'No matching files' : 'No files');

    const nums = totalPages > 1 ? buildPageNumbers(current, totalPages) : [1];
    const pageButtons = nums.map(item => {
      if (item === '…') return '<span class="fp-ellipsis" aria-hidden="true">…</span>';
      const active = item === current;
      return `<button type="button" class="fp-btn fp-page${active ? ' is-active' : ''}" data-file-page="${item}"${active ? ' aria-current="page"' : ''} aria-label="Page ${item}">${item}</button>`;
    }).join('');

    const perOptions = LIBRARY_PAGE_SIZES.map(sz => `<option value="${sz}"${sz === limit ? ' selected' : ''}>${sz} / page</option>`).join('');

    nav.hidden = false;
    nav.innerHTML = `
      <div class="fp-summary">${summary}</div>
      ${totalPages > 1 ? `
      <div class="fp-controls" role="group" aria-label="Page navigation">
        <button type="button" class="fp-btn fp-nav" data-file-page="1"${current <= 1 ? ' disabled' : ''} aria-label="First page" title="First page">«</button>
        <button type="button" class="fp-btn fp-nav" data-file-page="${current - 1}"${current <= 1 ? ' disabled' : ''} aria-label="Previous page" title="Previous page">‹ Prev</button>
        <div class="fp-pages">${pageButtons}</div>
        <button type="button" class="fp-btn fp-nav" data-file-page="${current + 1}"${current >= totalPages ? ' disabled' : ''} aria-label="Next page" title="Next page">Next ›</button>
        <button type="button" class="fp-btn fp-nav" data-file-page="${totalPages}"${current >= totalPages ? ' disabled' : ''} aria-label="Last page" title="Last page">»</button>
      </div>` : ''}
      <label class="fp-size">
        <span class="sr-only">Files per page</span>
        <select id="file-per-page" aria-label="Files per page">${perOptions}</select>
      </label>
    `;
  }

  function hydrateRowVideos(root) {
    if (rowMediaObserver) { try { rowMediaObserver.disconnect(); } catch { /* ignore */ } rowMediaObserver = null; }
    const nodes = root ? root.querySelectorAll('video[data-lazy-video]') : [];
    if (!nodes.length) return;
    const load = video => {
      if (!video || video.dataset.lazyLoaded === '1') return;
      video.dataset.lazyLoaded = '1';
      video.src = video.dataset.lazyVideo;
      video.preload = 'metadata';
    };
    if (!('IntersectionObserver' in window)) { nodes.forEach(load); return; }
    rowMediaObserver = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if (!entry.isIntersecting) return;
        rowMediaObserver.unobserve(entry.target);
        load(entry.target);
      });
    }, { rootMargin: '120px 0px' });
    nodes.forEach(node => rowMediaObserver.observe(node));
  }

  // A finished conversion changes the bytes behind the URL, so the list is
  // rebuilt once instead of leaving a stale thumbnail in place.
  function updateLibraryMetrics(data) {
    const files = (data && Array.isArray(data.files)) ? data.files : [];
    const stats = data && data.stats ? data.stats : null;
    const totalFiles = stats && Number.isFinite(Number(stats.files)) ? Number(stats.files) : files.length;
    const fileCount = $('#file-count');
    if (fileCount) fileCount.textContent = String(totalFiles);
    const fileStorage = $('#file-storage');
    if (fileStorage) {
      const totalBytes = stats && Number.isFinite(Number(stats.bytes))
        ? Number(stats.bytes)
        : files.reduce((sum, f) => sum + (Number(f && f.size) || 0), 0);
      fileStorage.textContent = totalFiles ? `${formatBytes(totalBytes)} stored in your library` : 'Available in your library';
    }
    const albumCount = $('#album-count');
    if (albumCount) albumCount.textContent = (data && Array.isArray(data.albums)) ? data.albums.length : 0;
  }

  let libraryRefreshTimer = 0;
  function scheduleLibraryRefresh(delay = 800) {
    if (libraryRefreshTimer) clearTimeout(libraryRefreshTimer);
    libraryRefreshTimer = setTimeout(() => {
      libraryRefreshTimer = 0;
      refreshLibrary().catch(() => {});
    }, delay);
  }

  async function refreshLibrary() {
    const query = $('#file-search');
    const q = query ? query.value.trim() : '';
    const limit = libraryPerPage;
    let offset = Math.max(0, (libraryPage - 1) * limit);
    let fresh = await getDashboard({ limit, offset, q });
    // If deleting items emptied the current page, step back to the last valid page.
    const total = fresh && fresh.pagination ? Number(fresh.pagination.total) || 0 : 0;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    if (libraryPage > totalPages) {
      libraryPage = totalPages;
      offset = Math.max(0, (libraryPage - 1) * limit);
      fresh = await getDashboard({ limit, offset, q });
    }
    if (libraryData) {
      libraryData.files = fresh.files || [];
      libraryData.stats = fresh.stats || libraryData.stats;
      libraryData.pagination = fresh.pagination || libraryData.pagination;
      libraryData.albums = fresh.albums || libraryData.albums;
      libraryData.user = fresh.user || libraryData.user;
    } else {
      libraryData = fresh;
    }
    syncLibraryUrl(libraryPage, libraryPerPage, q);
    updateLibraryMetrics(libraryData);
    renderFileList(libraryData.files);
  }

  function startProcessingPoll(files) {
    const names = (files || []).filter(f => f && f.processing && f.processing.phase !== 'done' && f.processing.phase !== 'skipped').map(f => f.name);
    if (processingPoll) { clearTimeout(processingPoll); processingPoll = 0; }
    if (!names.length) return;
    const tick = async () => {
      let jobs = {};
      try {
        const response = await fetch(`/api/progress?names=${encodeURIComponent(names.join(','))}`, { cache: 'no-store' });
        if (response.ok) jobs = (await response.json()).jobs || {};
      } catch { /* the next tick tries again */ }
      let stillBusy = false;
      for (const name of names) {
        const slot = document.querySelector(`[data-status="${name}"]`);
        const state = jobs[name];
        if (!slot) { if (state && state.busy) stillBusy = true; continue; }
        const text = processingLabel(state);
        const busy = Boolean(state && (state.busy || state.phase === 'queued'));
        if (!text) { slot.remove(); continue; }
        slot.classList.toggle('is-busy', busy);
        slot.textContent = text;
        if (busy) {
          stillBusy = true;
          if (!slot.firstElementChild) slot.insertAdjacentHTML('afterbegin', '<i class="file-status-dot" aria-hidden="true"></i>');
        }
      }
      if (stillBusy) processingPoll = setTimeout(tick, 4000);
      else {
        processingPoll = setTimeout(() => { refreshLibrary().catch(() => {}); }, 3000);
        // …and once more later, so the "Ready to play" confirmation clears
        // itself instead of waiting for a reload.
        setTimeout(() => { if (!processingPoll) refreshLibrary().catch(() => {}); }, 34 * 1000);
        processingPoll = 0;
      }
    };
    processingPoll = setTimeout(tick, 4000);
  }

  function fileRow(file) {
    const originalName = file.originalName || file.name;
    const preview = mediaPreview(file);
    const kind = mediaKind(file);
    return `<article class="file-row" data-file-name="${esc(`${originalName} ${file.name}`.toLowerCase())}"><label class="row-select" title="Select file (Shift-click for a range)"><input type="checkbox" data-select-file value="${esc(file.name)}" aria-label="Select ${esc(originalName)}"></label><div class="file-main">${preview ? `<span class="file-thumb"${kind === 'video' ? ` data-play="${esc(file.streamUrl || file.url)}" data-title="${esc(originalName)}" data-hls="${esc(file.hlsUrl || '')}" aria-label="Play ${esc(originalName)}"` : ''}>${preview}</span>` : `<span class="file-type">${icon(fileKind(file))}</span>`}<div class="file-labels"><div class="file-name" title="${esc(originalName)}">${esc(originalName)}</div><div class="file-sub">${esc(file.name)}</div>${processingChip(file)}</div></div><span class="file-size">${fileSize(file.size)}</span><span class="file-date">${dateShort(file.uploadedAt)}</span><div class="row-actions">${kind === 'video' ? `<button class="icon-button" type="button" data-play="${esc(file.streamUrl || file.url)}" data-title="${esc(originalName)}" data-hls="${esc(file.hlsUrl || '')}" aria-label="Play ${esc(originalName)}">${icon('play', true)}</button>` : ''}<button class="icon-button" type="button" data-copy="${esc(file.url)}" aria-label="Copy link for ${esc(originalName)}">${icon('copy', true)}</button><button class="icon-button" type="button" data-move-album="${esc(file.name)}" title="Move to album" aria-label="Move ${esc(originalName)} to album">${icon('folder', true)}</button><a class="icon-button" href="${esc(file.url)}" target="_blank" rel="noopener" aria-label="Open ${esc(originalName)}">${icon('external', true)}</a><button class="icon-button" type="button" data-delete="${esc(file.name)}" aria-label="Delete ${esc(originalName)}">${icon('trash', true)}</button></div></article>`;
  }
  function renderFileList(files, { append = false } = {}) {
    const target = $('#file-list');
    if (!target) return;
    const activeQ = String(($('#file-search') && $('#file-search').value) || '').trim();
    const totalFiles = libraryData && libraryData.stats
      ? Number(libraryData.stats.files) || 0
      : files.length;
    $('#file-table-head').hidden = !files.length && !append;
    if (!append) {
      if (!totalFiles && !activeQ) {
        target.innerHTML = `<div class="empty-state"><span class="upload-glyph">${icon('folder')}</span><h3>Your library is ready when you are.</h3><p>Uploads you make while signed in will appear here. Keep this little space for the files you want to find again.</p><button class="button button-quiet button-small" type="button" data-open-library-upload aria-expanded="false" aria-controls="library-upload-panel">Upload your first file ${icon('arrow', true)}</button></div>`;
      } else if (!files.length) {
        target.innerHTML = '';
      } else {
        target.innerHTML = files.map(fileRow).join('');
      }
    } else if (files.length) {
      target.insertAdjacentHTML('beforeend', files.map(fileRow).join(''));
    }
    const searchEmpty = $('#file-search-empty');
    if (searchEmpty) searchEmpty.hidden = !(activeQ && !target.querySelector('.file-row'));
    hydrateRowVideos(target);
    updateFileMore();
    startProcessingPoll(libraryData && Array.isArray(libraryData.files) ? libraryData.files : files);
    syncFileBulkBar();
  }
  // Shared multi-select state for the file list and the album grid. Hidden
  // search rows are dropped from the selection so "Delete selected" can never
  // touch a row the user cannot see.
  function syncBulkBar(prefix, itemSelector, rowSelector) {
    const bar = $(`#${prefix}-bulk-bar`);
    if (!bar) return [];
    const all = $$(itemSelector);
    const visible = all.filter(input => {
      const row = input.closest(rowSelector);
      return !row || !row.hidden;
    });
    const checked = all.filter(input => input.checked);
    bar.hidden = all.length === 0;
    const selectAll = $(`#${prefix}-select-all`);
    if (selectAll) {
      selectAll.disabled = visible.length === 0;
      selectAll.checked = visible.length > 0 && visible.every(input => input.checked);
      selectAll.indeterminate = checked.length > 0 && !selectAll.checked;
    }
    const count = $(`#${prefix}-selected-count`);
    if (count) count.textContent = `${checked.length} selected`;
    const clear = $(`#${prefix}-bulk-clear`);
    if (clear) clear.disabled = checked.length === 0;
    const remove = $(`#${prefix}-bulk-delete`);
    if (remove) remove.disabled = checked.length === 0;
    return checked.map(input => input.value);
  }
  // Shift-click selects (or clears) the range of visible rows between the last
  // clicked checkbox and this one, like a desktop file manager. Hidden search
  // matches are skipped, and a detached anchor (after a re-render) simply falls
  // back to a normal single selection.
  let fileSelectAnchor = null;
  let albumSelectAnchor = null;
  let albumFileSelectAnchor = null;
  function applyRangeSelection(input, anchor, itemSelector, rowSelector) {
    if (!anchor || anchor === input) return;
    const boxes = $$(itemSelector).filter(box => {
      const row = box.closest(rowSelector);
      return !row || !row.hidden;
    });
    const from = boxes.indexOf(anchor);
    const to = boxes.indexOf(input);
    if (from < 0 || to < 0) return;
    const [lo, hi] = from < to ? [from, to] : [to, from];
    for (let i = lo; i <= hi; i++) boxes[i].checked = input.checked;
  }
  function handleSelectClick(event, { itemSelector, rowSelector, labelSelector, getAnchor, setAnchor, sync }) {
    const direct = event.target.closest(itemSelector);
    const label = direct ? null : event.target.closest(labelSelector);
    const input = direct || (label ? label.querySelector(itemSelector) : null);
    if (!input) return;
    if (label) {
      // Clicking the padding of the 40px hit area: toggle it here so Shift
      // ranges work anywhere on the target, and cancel the label's own click.
      event.preventDefault();
      input.checked = !input.checked;
    }
    if (event.shiftKey) applyRangeSelection(input, getAnchor(), itemSelector, rowSelector);
    else setAnchor(input);
    sync();
  }
  function syncFileBulkBar() {
    $$('#file-list [data-select-file]').forEach(input => {
      const row = input.closest('.file-row');
      if (row && row.hidden && input.checked) input.checked = false;
    });
    return syncBulkBar('file', '#file-list [data-select-file]', '.file-row');
  }
  function syncAlbumBulkBar() {
    return syncBulkBar('album', '#album-grid [data-select-album]', '.album-card');
  }
  function syncAlbumFileBulkBar() {
    const all = $$('#album-view [data-select-album-file]');
    const visible = all.filter(box => {
      const card = box.closest('.album-item');
      return !card || !card.hidden;
    });
    const checked = all.filter(box => box.checked);
    const selected = checked.map(box => box.value);
    const pageRoot = $('#album-page');
    if (pageRoot) pageRoot.classList.toggle('has-selection', selected.length > 0);
    const dock = $('#album-selection-dock');
    if (dock) dock.hidden = selected.length === 0;
    const dockCount = $('#album-dock-count');
    if (dockCount) dockCount.textContent = `${selected.length} selected`;
    const selectToggle = $('#album-select-toggle');
    if (selectToggle) {
      const selecting = Boolean(pageRoot && (pageRoot.classList.contains('is-selecting') || selected.length > 0));
      selectToggle.setAttribute('aria-pressed', String(selecting));
      selectToggle.textContent = selecting ? 'Done' : 'Select';
    }
    const dockAll = $('#album-dock-select-all');
    if (dockAll) {
      const allSelected = visible.length > 0 && visible.every(box => box.checked);
      dockAll.disabled = visible.length === 0;
      dockAll.textContent = allSelected ? 'Deselect all' : `Select all (${visible.length})`;
    }
    const unlink = $('#album-file-bulk-remove');
    if (unlink) unlink.disabled = selected.length === 0;
    const remove = $('#album-file-bulk-delete');
    if (remove) remove.disabled = selected.length === 0;
    return selected;
  }
  async function initLibrary() {
    signOut($('[data-logout]'));
    try {
      const params = new URLSearchParams(window.location.search);
      const urlPage = parseInt(params.get('page'), 10);
      libraryPage = Number.isFinite(urlPage) && urlPage > 0 ? urlPage : 1;
      const urlQ = String(params.get('q') || '').trim();
      const searchInput = $('#file-search');
      if (searchInput && urlQ) searchInput.value = urlQ;

      let offset = (libraryPage - 1) * libraryPerPage;
      let data = await getDashboard({ limit: libraryPerPage, offset, q: urlQ });
      const totalInitial = data && data.pagination ? Number(data.pagination.total) || 0 : 0;
      const maxPageInitial = Math.max(1, Math.ceil(totalInitial / libraryPerPage));
      if (libraryPage > maxPageInitial) {
        libraryPage = maxPageInitial;
        offset = (libraryPage - 1) * libraryPerPage;
        data = await getDashboard({ limit: libraryPerPage, offset, q: urlQ });
      }
      syncLibraryUrl(libraryPage, libraryPerPage, urlQ);

      libraryData = data;
      $('[data-username]').textContent = data.user.username;
      $('[data-avatar]').textContent = data.user.username.slice(0, 1).toUpperCase();
      updateLibraryMetrics(data);
      renderFileList(data.files);

      const applySearch = () => {
        const query = $('#file-search').value.trim().toLowerCase();
        const totalFiles = data.pagination ? Number(data.pagination.total) || 0 : data.files.length;
        $('#file-search-empty').hidden = !(query && totalFiles === 0) && !(query && !data.files.length);
        syncFileBulkBar();
      };
      let searchSeq = 0;
      let librarySearchTimer = 0;
      const loadLibraryPage = async (nextPage, { scroll = false } = {}) => {
        const query = $('#file-search').value.trim();
        const targetPage = Math.max(1, Number(nextPage) || 1);
        const seq = (searchSeq += 1);
        const listEl = $('#file-list');
        if (listEl) listEl.classList.add('is-loading-page');
        try {
          const fresh = await getDashboard({
            limit: libraryPerPage,
            offset: (targetPage - 1) * libraryPerPage,
            q: query,
          });
          if (seq !== searchSeq) return;
          const total = fresh && fresh.pagination ? Number(fresh.pagination.total) || 0 : 0;
          const totalPages = Math.max(1, Math.ceil(total / libraryPerPage));
          libraryPage = Math.max(1, Math.min(totalPages, targetPage));
          data.files = fresh.files || [];
          data.stats = fresh.stats || data.stats;
          data.pagination = fresh.pagination || data.pagination;
          data.albums = fresh.albums || data.albums;
          data.user = fresh.user || data.user;
          syncLibraryUrl(libraryPage, libraryPerPage, query);
          updateLibraryMetrics(data);
          renderFileList(data.files);
          applySearch();
          if (scroll) {
            const card = document.querySelector('.library-card');
            if (card && typeof card.scrollIntoView === 'function') {
              card.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          }
        } finally {
          if (seq === searchSeq && listEl) listEl.classList.remove('is-loading-page');
        }
      };
      libraryGoToPage = loadLibraryPage;

      $('#file-search').oninput = () => {
        clearTimeout(librarySearchTimer);
        librarySearchTimer = setTimeout(async () => {
          try {
            await loadLibraryPage(1, { scroll: false });
          } catch (error) {
            toast(messageForError(error, 'Could not search your files. Try again.'), 'error');
          }
        }, 280);
      };

      const paginationEl = $('#file-pagination');
      if (paginationEl) {
        paginationEl.addEventListener('click', async event => {
          const btn = event.target.closest('[data-file-page]');
          if (!btn || btn.disabled) return;
          const targetPage = Number(btn.dataset.filePage);
          if (!Number.isFinite(targetPage) || targetPage === libraryPage) return;
          try {
            await loadLibraryPage(targetPage, { scroll: true });
          } catch (error) {
            toast(messageForError(error, 'Could not load that page. Try again.'), 'error');
          }
        });
        paginationEl.addEventListener('change', async event => {
          if (event.target.id !== 'file-per-page') return;
          const nextPer = Number(event.target.value);
          if (!LIBRARY_PAGE_SIZES.includes(nextPer)) return;
          libraryPerPage = nextPer;
          try { localStorage.setItem(LIBRARY_PER_PAGE_KEY, String(nextPer)); } catch { /* ignore */ }
          try {
            await loadLibraryPage(1, { scroll: true });
          } catch (error) {
            toast(messageForError(error, 'Could not update page size. Try again.'), 'error');
          }
        });
      }
      const fileListEl = $('#file-list');
      fileListEl.addEventListener('mouseover', event => {
        const v = event.target.closest('.file-thumb video');
        if (!v) return;
        if (v.dataset.lazyVideo && !v.dataset.lazyLoaded) {
          v.dataset.lazyLoaded = '1';
          v.src = v.dataset.lazyVideo;
          v.preload = 'metadata';
        }
        v.play().catch(() => {});
      });
      fileListEl.addEventListener('mouseout', event => {
        const v = event.target.closest('.file-thumb video');
        if (v) { v.pause(); v.currentTime = 0; }
      });
      fileListEl.addEventListener('change', event => {
        if (event.target.matches('[data-select-file]')) syncFileBulkBar();
      });
      fileListEl.addEventListener('click', event => {
        handleSelectClick(event, {
          itemSelector: '[data-select-file]',
          rowSelector: '.file-row',
          labelSelector: 'label.row-select',
          getAnchor: () => fileSelectAnchor,
          setAnchor: input => { fileSelectAnchor = input; },
          sync: syncFileBulkBar,
        });
      });
      const selectAllFiles = $('#file-select-all');
      if (selectAllFiles) selectAllFiles.addEventListener('change', () => {
        fileSelectAnchor = null;
        $$('#file-list [data-select-file]').forEach(input => {
          const row = input.closest('.file-row');
          if (!row || !row.hidden) input.checked = selectAllFiles.checked;
        });
        syncFileBulkBar();
      });
      const clearFiles = $('#file-bulk-clear');
      if (clearFiles) clearFiles.addEventListener('click', () => {
        fileSelectAnchor = null;
        $$('#file-list [data-select-file]').forEach(input => { input.checked = false; });
        syncFileBulkBar();
        $('#file-select-all')?.focus();
      });
      const bulkDeleteFiles = $('#file-bulk-delete');
      if (bulkDeleteFiles) bulkDeleteFiles.addEventListener('click', async () => {
        const names = syncFileBulkBar();
        if (!names.length) return;
        const label = names.length === 1 ? '1 selected file' : `${names.length} selected files`;
        if (!window.confirm(`Delete ${label}? ${names.length === 1 ? 'Its link' : 'Their links'} will stop working. This cannot be undone.`)) return;
        bulkDeleteFiles.disabled = true;
        bulkDeleteFiles.textContent = 'Deleting…';
        try {
          const body = new FormData();
          body.append('reqtype', 'deletefiles');
          body.append('userhash', getCookie('userhash'));
          body.append('files', names.join(' '));
          const result = await fetch('/user/api.php', { method: 'POST', body });
          const message = await result.text();
          if (!result.ok) { toast(friendlyServerMessage(message, result) || 'The selected files could not be deleted. Try again.', 'error'); return; }
          const removed = new Set(names);
          let removedBytes = 0;
          data.files = data.files.filter(item => {
            if (!removed.has(item.name)) return true;
            removedBytes += Number(item.size) || 0;
            return false;
          });
          if (data.stats) {
            data.stats.files = Math.max(0, (Number(data.stats.files) || 0) - removed.size);
            data.stats.bytes = Math.max(0, (Number(data.stats.bytes) || 0) - removedBytes);
          }
          if (data.pagination) {
            data.pagination.total = Math.max(0, (Number(data.pagination.total) || 0) - removed.size);
            data.pagination.nextOffset = Math.max(0, (Number(data.pagination.nextOffset) || data.files.length) - removed.size);
          }
          updateLibraryMetrics(data);
          renderFileList(data.files);
          applySearch();
          toast(`Deleted ${names.length} file${names.length === 1 ? '' : 's'}.`);
        } catch (error) {
          toast(messageForError(error, 'The selected files could not be deleted. Try again.'), 'error');
        } finally {
          fileSelectAnchor = null;
          if (bulkDeleteFiles.isConnected) { bulkDeleteFiles.textContent = 'Delete selected'; syncFileBulkBar(); }
        }
      });
      initLibraryUpload(data, applySearch);
      $('#file-list').onclick = async event => {
        const play = event.target.closest('[data-play]');
        if (play) {
          const pf = data.files.find(item => item.url === play.dataset.play || item.streamUrl === play.dataset.play) || null;
          openMediaPlayer(play.dataset.play, play.dataset.title || '', play, pf);
          return;
        }
        const copy = event.target.closest('[data-copy]');
        const remove = event.target.closest('[data-delete]');
        const moveAlbum = event.target.closest('[data-move-album]');
        if (copy) await copyText(copy.dataset.copy);
        if (moveAlbum) {
          const albums = Array.isArray(data.albums) ? data.albums : [];
          if (!albums.length) { toast('Create an album first from the Albums page.', 'bad'); return; }
          const target = await new Promise(resolve => {
            const dialog = document.createElement('dialog');
            dialog.style.cssText = 'width:min(460px,calc(100% - 32px));max-height:calc(100dvh - 32px);padding:0;border:1px solid var(--border,#d8cde2);border-radius:calc(var(--radius,10px) + 6px);background:var(--card,#fff);color:var(--card-foreground,#1f1726);box-shadow:0 24px 70px rgba(0,0,0,.35);';
            dialog.innerHTML = `
              <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:18px 20px 12px;">
                <div>
                  <h2 style="margin:0;font-size:17px;line-height:1.3;">Move to album</h2>
                  <p style="margin:4px 0 0;font-size:12.5px;color:var(--muted-foreground,#6b5d78);overflow-wrap:anywhere;">${esc(moveAlbum.dataset.moveAlbum)}</p>
                </div>
                <button type="button" data-ap-close style="padding:6px 10px;border:1px solid var(--border,#d8cde2);border-radius:var(--radius,8px);background:transparent;color:inherit;cursor:pointer;font-size:13px;">Close</button>
              </div>
              <div style="padding:0 20px 12px;display:grid;gap:10px;">
                <input type="search" data-ap-search placeholder="Search albums by name or code…" autocomplete="off" style="width:100%;box-sizing:border-box;min-height:40px;padding:8px 12px;border:1px solid var(--border,#d8cde2);border-radius:var(--radius,8px);background:var(--background,#faf7fc);color:inherit;font:inherit;font-size:14px;">
                <ul data-ap-list style="list-style:none;margin:0;padding:0;max-height:min(48vh,320px);overflow-y:auto;display:grid;gap:6px;"></ul>
                <p data-ap-empty hidden style="margin:8px 0;text-align:center;font-size:13px;color:var(--muted-foreground,#6b5d78);">No albums match your search.</p>
              </div>
              <div style="display:flex;justify-content:flex-end;padding:0 20px 18px;">
                <button type="button" data-ap-cancel style="padding:8px 14px;border:1px solid var(--border,#d8cde2);border-radius:var(--radius,8px);background:transparent;color:inherit;cursor:pointer;font-size:13px;">Cancel</button>
              </div>`;
            document.body.appendChild(dialog);
            const searchEl = dialog.querySelector('[data-ap-search]');
            const listEl = dialog.querySelector('[data-ap-list]');
            const emptyEl = dialog.querySelector('[data-ap-empty]');
            let filtered = albums.slice();
            let done = false;
            const finish = val => {
              if (done) return;
              done = true;
              if (dialog.open) dialog.close();
              dialog.remove();
              resolve(val || null);
            };
            const renderList = () => {
              const q = String(searchEl.value || '').trim().toLowerCase();
              filtered = q ? albums.filter(a =>
                String(a.title || '').toLowerCase().includes(q)
                || String(a.short || '').toLowerCase().includes(q)
              ) : albums.slice();
              listEl.innerHTML = '';
              for (const a of filtered) {
                const count = Number(a.fileCount ?? a.count ?? (Array.isArray(a.files) ? a.files.length : 0));
                const meta = `${Number.isFinite(count) ? `${count} ${count === 1 ? 'file' : 'files'} · ` : ''}${a.short}`;
                const li = document.createElement('li');
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.style.cssText = 'width:100%;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border:1px solid var(--border,#d8cde2);border-radius:var(--radius,8px);background:var(--background,#faf7fc);color:inherit;text-align:left;cursor:pointer;font:inherit;';
                btn.innerHTML = `<span style="font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(a.title || a.short)}</span><span style="flex:none;font-size:12px;color:var(--muted-foreground,#6b5d78);font-variant-numeric:tabular-nums;">${esc(meta)}</span>`;
                btn.addEventListener('click', () => finish(a));
                btn.addEventListener('mouseenter', () => { btn.style.borderColor = 'var(--primary,#8b5cf6)'; });
                btn.addEventListener('mouseleave', () => { btn.style.borderColor = 'var(--border,#d8cde2)'; });
                li.appendChild(btn);
                listEl.appendChild(li);
              }
              emptyEl.hidden = filtered.length > 0;
            };
            renderList();
            searchEl.addEventListener('input', renderList);
            searchEl.addEventListener('keydown', e => {
              if (e.key === 'Enter' && filtered.length) { e.preventDefault(); finish(filtered[0]); }
            });
            dialog.querySelector('[data-ap-close]').addEventListener('click', () => finish(null));
            dialog.querySelector('[data-ap-cancel]').addEventListener('click', () => finish(null));
            dialog.addEventListener('cancel', e => { e.preventDefault(); finish(null); });
            dialog.addEventListener('click', e => { if (e.target === dialog) finish(null); });
            dialog.showModal();
            setTimeout(() => { try { searchEl.focus(); } catch { /* noop */ } }, 10);
          });
          if (!target) return;
          moveAlbum.disabled = true;
          try {
            const body = new FormData();
            body.append('reqtype', 'addtoalbum');
            body.append('userhash', getCookie('userhash'));
            body.append('short', target.short);
            body.append('files', moveAlbum.dataset.moveAlbum);
            const res = await fetch('/user/api.php', { method: 'POST', credentials: 'same-origin', body });
            if (!res.ok) throw new Error((await res.text().catch(() => '')) || 'Could not move file to album.');
            toast(`Added to “${target.title}”.`, 'good');
          } catch (err) {
            toast(err.message || 'Could not move file to album.', 'bad');
          } finally {
            moveAlbum.disabled = false;
          }
        }
        if (remove) {
          const file = data.files.find(item => item.name === remove.dataset.delete);
          const name = file?.originalName || file?.name || 'this file';
          if (!window.confirm(`Delete “${name}”? Its link will stop working.`)) return;
          remove.disabled = true;
          try {
            const body = new FormData(); body.append('reqtype', 'deletefiles'); body.append('userhash', getCookie('userhash')); body.append('files', remove.dataset.delete);
            const result = await fetch('/user/api.php', { method: 'POST', body });
            const message = await result.text();
            if (!result.ok) { toast(friendlyServerMessage(message, result) || 'The file could not be deleted. Try again.', 'error'); return; }
            const removedName = remove.dataset.delete;
            const removedFile = data.files.find(item => item.name === removedName);
            data.files = data.files.filter(item => item.name !== removedName);
            if (data.stats) {
              data.stats.files = Math.max(0, (Number(data.stats.files) || 0) - 1);
              data.stats.bytes = Math.max(0, (Number(data.stats.bytes) || 0) - (Number(removedFile && removedFile.size) || 0));
            }
            if (data.pagination) {
              data.pagination.total = Math.max(0, (Number(data.pagination.total) || 0) - 1);
              data.pagination.nextOffset = Math.max(0, (Number(data.pagination.nextOffset) || data.files.length) - 1);
            }
            updateLibraryMetrics(data);
            renderFileList(data.files); applySearch();
            toast('File deleted. Its link no longer works.');
          } catch (error) { toast(messageForError(error, 'The file could not be deleted. Try again.'), 'error'); }
          finally { if (remove.isConnected) remove.disabled = false; }
        }
      };
    } catch (error) { if (error.message !== 'Please sign in.') { const msg = messageForError(error, 'Could not load your files. Please try again.'); $('#file-list').innerHTML = `<div class="empty-state"><h3>We couldn't load your files.</h3><p>${esc(msg)} Your files have not been changed.</p><button class="button button-quiet" type="button" data-retry>Try again</button></div>`; $('#file-list [data-retry]')?.addEventListener('click', () => location.reload()); } }
  }
  function initLibraryUpload(data, applySearch) {
    const panel = $('#library-upload-panel');
    const input = $('#library-file-input');
    const dropzone = $('#library-upload-dropzone');
    const status = $('#library-upload-status');
    const progress = $('#library-upload-progress');
    const progressBar = $('#library-upload-progress-bar');
    const filename = $('#library-upload-filename');
    const result = $('#library-upload-result');
    const triggers = () => $$('[data-open-library-upload]');
    const setExpanded = expanded => triggers().forEach(button => button.setAttribute('aria-expanded', String(expanded)));
    let request = null;

    function openPanel(openPicker = true) {
      panel.hidden = false;
      setExpanded(true);
      panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      if (openPicker) input.click();
    }

    $('.legacy-user-panel').addEventListener('click', event => {
      const trigger = event.target.closest('[data-open-library-upload]');
      if (!trigger || request) return;
      openPanel();
    });
    // The account nav "Upload" link points at a hash on this same page, so a
    // click while already here fires hashchange without re-running init.
    const syncUploadHash = () => { if (location.hash === '#library-upload-panel') openPanel(false); };
    syncUploadHash();
    window.addEventListener('hashchange', syncUploadHash);
    $('#library-upload-close').addEventListener('click', () => {
      if (request) return;
      panel.hidden = true;
      setExpanded(false);
      triggers()[0]?.focus();
    });

    // Files picked while another upload is running wait here instead of being
    // dropped. One upload at a time in this panel; the batch path runs several.
    const libraryQueue = [];
    const showQueued = () => {
      if (!libraryQueue.length || !status) return;
      status.textContent = `${libraryQueue.length} file${libraryQueue.length === 1 ? '' : 's'} waiting to upload…`;
      status.dataset.kind = '';
    };

    function upload(file) {
      if (!file) return;
      if (request) { libraryQueue.push(file); showQueued(); return; }
      if (file.size > MAX_UPLOAD_BYTES) {
        filename.textContent = '';
        status.textContent = tooLargeMessage(file.name);
        status.dataset.kind = 'error';
        input.value = '';
        return;
      }

      filename.textContent = file.name;
      status.textContent = 'Preparing your upload…';
      status.dataset.kind = '';
      result.replaceChildren();
      progress.hidden = false;
      progress.setAttribute('aria-valuenow', '0');
      progressBar.style.transform = 'scaleX(0)';
      const meter = createProgressMeter({
        track: progress,
        bar: progressBar,
        setStatus: text => { status.textContent = text; },
        label: 'Uploading',
      });
      meter.setPhase('preparing');
      foregroundUploads++;
      input.disabled = true;
      $('#library-upload-close').disabled = true;
      triggers().forEach(button => { button.disabled = true; });
      dropzone.setAttribute('aria-busy', 'true');

      const controller = new AbortController();
      const useLarge = LARGE_UPLOADS && file.size > MAX_FILE_BYTES;
      request = controller;
      input.value = '';
      result.innerHTML = '<button class="button button-quiet button-small" type="button" data-cancel-upload>Cancel upload</button>';
      result.querySelector('[data-cancel-upload]').onclick = () => controller.abort();
      (async () => {
        try {
          let url;
          if (useLarge) {
            meter.setPhase('uploading');
            url = await largeUpload(file, {
              userhash: getCookie('userhash'),
              signal: controller.signal,
              onProgress: (sent, total) => meter.update(sent, total),
              onAck: bytes => meter.ack(bytes),
            });
            meter.setPhase('finalizing');
          } else {
            meter.setPhase('hashing');
            const sha256 = await sha256File(file);
            const existing = findSession(file);
            meter.setPhase('uploading');
            const { session, job } = await chunkedUpload(file, {
              userhash: getCookie('userhash'), sha256, session: existing,
              signal: controller.signal,
              onProgress: (sent, total) => meter.update(sent, total),
              onAck: bytes => meter.ack(bytes),
            });
            meter.setPhase('finalizing');
            if (session.url) {
              url = session.url;
              clearSession(file);
            } else {
              saveSession(file, session);
              meter.setPhase('processing');
              url = await pollJob(job.status_url, state => {
                meter.setPhase(state === 'uploading' ? 'finalizing' : 'processing');
              }, controller.signal);
              clearSession(file);
            }
          }
          meter.stop();
          progress.hidden = true;
          progress.classList.remove('is-indeterminate');
          const name = new URL(url, location.origin).pathname.split('/').pop();
          data.files.unshift({ name, originalName: file.name, mime: file.type || 'application/octet-stream', size: file.size, uploadedAt: Date.now(), url });
          if (data.stats) {
            data.stats.files = (Number(data.stats.files) || 0) + 1;
            data.stats.bytes = (Number(data.stats.bytes) || 0) + (Number(file.size) || 0);
          }
          if (data.pagination) {
            data.pagination.total = (Number(data.pagination.total) || 0) + 1;
            data.pagination.nextOffset = (Number(data.pagination.nextOffset) || data.files.length - 1) + 1;
          }
          updateLibraryMetrics(data);
          renderFileList(data.files);
          applySearch();
          status.textContent = 'Upload complete. Your file is now in My files.' + embedHint(file);
          status.dataset.kind = 'success';
          result.innerHTML = `<div class="result-link"><a href="${esc(url)}" target="_blank" rel="noopener">Open uploaded file</a><button class="classic-copy" type="button" data-upload-copy>Copy link</button></div>`;
          $('[data-upload-copy]', result).addEventListener('click', () => copyText(url));
        } catch (error) {
          meter.stop();
          progress.hidden = true;
          progress.classList.remove('is-indeterminate');
          status.textContent = controller.signal.aborted ? 'Upload cancelled.' : (error.message || 'The upload could not be completed.');
          status.dataset.kind = 'error';
        } finally {
          finish();
        }
      })();

      function finish() {
        request = null;
        foregroundUploads--;
        input.disabled = false;
        $('#library-upload-close').disabled = false;
        triggers().forEach(button => { button.disabled = false; });
        dropzone.removeAttribute('aria-busy');
        result.querySelector('[data-cancel-upload]')?.remove();
        // The row was added from the upload response, which cannot know whether
        // a conversion will follow. Re-reading the library brings the status
        // with it, so the card says "Converting 12%" instead of nothing. Debounce
        // it so a queue of uploads does not trigger one full refresh per file.
        scheduleLibraryRefresh(900);
      }
    }

    function batchUploadLibrary(files) {
      if (request) return;
      const tooBig = files.find(f => f.size > MAX_UPLOAD_BYTES);
      if (tooBig) {
        filename.textContent = '';
        status.textContent = `${tooLargeMessage(tooBig.name)} No files were uploaded.`;
        status.dataset.kind = 'error';
        input.value = '';
        return;
      }
      filename.textContent = `${files.length} files selected`;
      status.textContent = 'Preparing your upload…';
      status.dataset.kind = '';
      result.replaceChildren();
      progress.hidden = false;
      progressBar.style.transform = 'scaleX(0)';
      foregroundUploads++;
      input.disabled = true;
      $('#library-upload-close').disabled = true;
      triggers().forEach(button => { button.disabled = true; });
      dropzone.setAttribute('aria-busy', 'true');
      input.value = '';
      let queue;
      request = { abort: () => queue?.cancel() };
      const renderLibraryBatch = batchView(result, status, progress, progressBar, file => upload(file));
      batchUploadFiles(files, { userhash: getCookie('userhash'), onQueue: q => { queue = q; }, onUpdate: (s, i) => renderLibraryBatch(s, i, queue) }).then(q => {
        queue = q;
        const fresh = q.items.filter(i => i.status === 'done' && i.url).map(i => {
          const name = new URL(i.url, location.origin).pathname.split('/').pop();
          return { name, originalName: i.label, mime: 'application/octet-stream', size: i.total, uploadedAt: Date.now(), url: i.url };
        });
        data.files.unshift(...fresh);
        if (data.stats) {
          data.stats.files = (Number(data.stats.files) || 0) + fresh.length;
          data.stats.bytes = (Number(data.stats.bytes) || 0) + fresh.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
        }
        if (data.pagination) {
          data.pagination.total = (Number(data.pagination.total) || 0) + fresh.length;
          data.pagination.nextOffset = (Number(data.pagination.nextOffset) || data.files.length - fresh.length) + fresh.length;
        }
        updateLibraryMetrics(data);
        renderFileList(data.files);
        applySearch();
        const s = q.stats;
        status.textContent = batchSummary(s) + (s.done ? ' · Added to My files.' : '');
        status.dataset.kind = s.failed ? 'error' : s.cancelled ? '' : 'success';
      }).catch(err => { status.textContent = messageForError(err, 'The batch could not be uploaded.'); status.dataset.kind = 'error'; })
        .finally(() => {
          request = null;
          foregroundUploads--;
          input.disabled = false;
          $('#library-upload-close').disabled = false;
          triggers().forEach(button => { button.disabled = false; });
          dropzone.removeAttribute('aria-busy');
          const next = libraryQueue.shift();
          if (next) { showQueued(); queueMicrotask(() => upload(next)); }
        });
    }

    const pickFiles = list => {
      const files = Array.from(list || []);
      if (!files.length) return;
      if (files.length === 1) { upload(files[0]); return; }
      if (request) { libraryQueue.push(...files); showQueued(); return; }
      batchUploadLibrary(files);
    };
    input.addEventListener('change', () => pickFiles(input.files));
    ['dragenter', 'dragover'].forEach(type => dropzone.addEventListener(type, event => {
      event.preventDefault();
      dropzone.classList.add('is-dragging');
    }));
    ['dragleave', 'drop'].forEach(type => dropzone.addEventListener(type, event => {
      event.preventDefault();
      dropzone.classList.remove('is-dragging');
    }));
    dropzone.addEventListener('drop', event => { event.preventDefault(); pickFiles(event.dataTransfer.files); });
  }
  async function initAlbums() {
    signOut($('[data-logout]'));
    try {
      const data = await getDashboard();
      $('[data-username]').textContent = data.user.username;
      $('[data-avatar]').textContent = data.user.username.slice(0, 1).toUpperCase();
      const grid = $('#album-grid');
      const newAlbumButton = $('#new-album');
      const wrap = $('#album-form-wrap');
      const fieldset = $('#album-files');
      const albumsSearchInput = $('#albums-list-search');
      const pickerSelected = new Set();
      const pickerOptionHtml = file => `<label class="album-file-option" data-picker-label="${esc(`${file.originalName || file.name} ${file.name}`.toLowerCase())}"><input type="checkbox" name="files" value="${esc(file.name)}"${pickerSelected.has(file.name) ? ' checked' : ''}><span>${esc(file.originalName || file.name)} <small>${fileSize(file.size)}</small></span></label>`;
      const fillFieldset = () => {
        fieldset.dataset.loaded = 'true';
        const totalFiles = data.stats ? Number(data.stats.files) || 0 : data.files.length;
        if (!totalFiles && !data.files.length) {
          fieldset.innerHTML = '<legend class="field-label">Or choose existing files</legend><p class="option-note">You do not have any files to add yet. Upload a file while signed in, then return here.</p>';
          return;
        }
        fieldset.innerHTML = `<legend class="field-label">Or choose existing files</legend><input class="search-box" id="album-picker-search" type="search" placeholder="Search all your files…" autocomplete="off" aria-label="Search files to add" style="width:100%;margin-bottom:8px;"><div id="album-picker-results">${data.files.map(pickerOptionHtml).join('')}</div><p class="option-note" id="album-picker-note">Showing recent files; type to search older uploads.</p>`;
        const results = $('#album-picker-results');
        const pSearch = $('#album-picker-search');
        fieldset.onchange = event => {
          const box = event.target.closest('input[name="files"]');
          if (!box) return;
          if (box.checked) pickerSelected.add(box.value);
          else pickerSelected.delete(box.value);
        };
        let pickerTimer = 0;
        let pickerSeq = 0;
        if (pSearch && results) {
          pSearch.addEventListener('input', () => {
            clearTimeout(pickerTimer);
            pickerTimer = setTimeout(async () => {
              const seq = (pickerSeq += 1);
              const q = pSearch.value.trim();
              try {
                const fresh = await getDashboard({ limit: 100, offset: 0, q });
                if (seq !== pickerSeq || !results.isConnected) return;
                const files = Array.isArray(fresh.files) ? fresh.files : [];
                results.innerHTML = files.length ? files.map(pickerOptionHtml).join('') : '<p class="option-note">No files match that search.</p>';
                const note = $('#album-picker-note');
                if (note) note.textContent = q ? `${files.length} matching file${files.length === 1 ? '' : 's'}` : 'Showing recent files; type to search older uploads.';
              } catch {
                if (seq === pickerSeq && results.isConnected) results.innerHTML = '<p class="option-note">Could not search files. Try again.</p>';
              }
            }, 260);
          });
        }
      };
      function openAlbumForm() {
        wrap.hidden = false;
        newAlbumButton.setAttribute('aria-expanded', 'true');
        wrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
        $('#album-title').focus();
        if (!fieldset.dataset.loaded) fillFieldset();
      }
      const showAlbums = () => {
        const q = albumsSearchInput ? albumsSearchInput.value.trim().toLowerCase() : '';
        if (data.albums.length) {
          const visible = q
            ? data.albums.filter(a => `${a.title || ''} ${a.description || ''} ${a.short || ''}`.toLowerCase().includes(q))
            : data.albums;
          if (!visible.length) {
            grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1"><h3>No albums match “${esc(q)}”.</h3><p>Try a different name or short code.</p></div>`;
            syncAlbumBulkBar();
            return;
          }
          grid.innerHTML = visible.map(album => `<article class="album-card"><label class="album-select" title="Select album (Shift-click for a range)"><input type="checkbox" data-select-album value="${esc(album.short)}" aria-label="Select album ${esc(album.title)}"></label><span class="album-icon">${icon('album')}</span><h3>${esc(album.title)}</h3><p>${esc(album.description || 'A collection of your files.')}</p><div class="album-url"><a href="/a/${esc(album.short)}">/a/${esc(album.short)}</a><span class="album-actions"><button class="icon-button" type="button" data-copy="${esc(location.origin)}/a/${esc(album.short)}" aria-label="Copy album link">${icon('copy', true)}</button><button class="icon-button" type="button" data-delete-album="${esc(album.short)}" aria-label="Delete album ${esc(album.title)}">${icon('trash', true)}</button></span></div></article>`).join('');
          syncAlbumBulkBar();
          return;
        }
        const totalFiles = data.stats ? Number(data.stats.files) || 0 : data.files.length;
        grid.innerHTML = totalFiles
          ? `<div class="empty-state" style="grid-column:1/-1"><span class="upload-glyph">${icon('album')}</span><h3>Your files are ready.</h3><p>You have ${totalFiles} file${totalFiles === 1 ? '' : 's'} in your library. Group them into an album to get one shareable link.</p><button class="button button-dark button-small" type="button" data-create-album>Create your first album</button></div>`
          : `<div class="empty-state" style="grid-column:1/-1"><span class="upload-glyph">${icon('album')}</span><h3>No albums yet.</h3><p>Upload a file while signed in, then come back here to group it into an album.</p><a class="button button-dark button-small" href="/user/index.php#library-upload-panel">Upload a file</a></div>`;
        grid.querySelector('[data-create-album]')?.addEventListener('click', openAlbumForm);
        syncAlbumBulkBar();
      };
      if (albumsSearchInput) albumsSearchInput.addEventListener('input', showAlbums);
      const syncAfterDelete = async removedShorts => {
        try {
          const fresh = await getDashboard();
          data.albums = fresh.albums;
          data.files = fresh.files;
        } catch {
          data.albums = data.albums.filter(item => !removedShorts.includes(item.short));
        }
        fieldset.dataset.loaded = '';
        if (!wrap.hidden) fillFieldset();
        const count = $('#album-count'); if (count) count.textContent = data.albums.length;
        showAlbums();
      };
      showAlbums();
      grid.addEventListener('change', event => {
        if (event.target.matches('[data-select-album]')) syncAlbumBulkBar();
      });
      grid.addEventListener('click', event => {
        handleSelectClick(event, {
          itemSelector: '[data-select-album]',
          rowSelector: '.album-card',
          labelSelector: 'label.album-select',
          getAnchor: () => albumSelectAnchor,
          setAnchor: input => { albumSelectAnchor = input; },
          sync: syncAlbumBulkBar,
        });
      });
      const selectAllAlbums = $('#album-select-all');
      if (selectAllAlbums) selectAllAlbums.addEventListener('change', () => {
        albumSelectAnchor = null;
        $$('#album-grid [data-select-album]').forEach(input => { input.checked = selectAllAlbums.checked; });
        syncAlbumBulkBar();
      });
      const clearAlbums = $('#album-bulk-clear');
      if (clearAlbums) clearAlbums.addEventListener('click', () => {
        albumSelectAnchor = null;
        $$('#album-grid [data-select-album]').forEach(input => { input.checked = false; });
        syncAlbumBulkBar();
        $('#album-select-all')?.focus();
      });
      const bulkDeleteAlbums = $('#album-bulk-delete');
      if (bulkDeleteAlbums) bulkDeleteAlbums.addEventListener('click', async () => {
        const shorts = syncAlbumBulkBar();
        if (!shorts.length) return;
        const label = shorts.length === 1 ? '1 selected album' : `${shorts.length} selected albums`;
        if (!window.confirm(`Delete ${label}? Their links will stop working for everyone. Files uploaded directly to ${shorts.length === 1 ? 'this album' : 'these albums'} are deleted permanently; Vault files stay in their library.`)) return;
        bulkDeleteAlbums.disabled = true;
        bulkDeleteAlbums.textContent = 'Deleting…';
        try {
          const message = await requestDeleteAlbums(shorts);
          await syncAfterDelete(shorts);
          toast(message || `Deleted ${shorts.length} album${shorts.length === 1 ? '' : 's'}.`);
        } catch (error) {
          toast(messageForError(error, 'The selected albums could not be deleted. Try again.'), 'error');
        } finally {
          albumSelectAnchor = null;
          if (bulkDeleteAlbums.isConnected) { bulkDeleteAlbums.textContent = 'Delete selected'; syncAlbumBulkBar(); }
        }
      });
      grid.onclick = async event => {
        const copyButton = event.target.closest('[data-copy]');
        if (copyButton) { copyText(copyButton.dataset.copy); return; }
        const deleteButton = event.target.closest('[data-delete-album]');
        if (!deleteButton) return;
        const album = data.albums.find(item => item.short === deleteButton.dataset.deleteAlbum);
        if (!album) return;
        if (!window.confirm(`Delete album “${album.title}”? Its link will stop working for everyone. Files uploaded directly to this album are deleted permanently; Vault files stay in their library.`)) return;
        deleteButton.disabled = true;
        try {
          const message = await requestDeleteAlbum(album.short);
          await syncAfterDelete([album.short]);
          toast(message || 'Album deleted. Its link no longer works.');
        } catch (error) {
          toast(messageForError(error, 'The album could not be deleted. Try again.'), 'error');
        } finally { if (deleteButton.isConnected) deleteButton.disabled = false; }
      };
      newAlbumButton.onclick = openAlbumForm;
      $('#cancel-album').onclick = () => { $('#album-form').reset(); pickerSelected.clear(); $('#album-error').textContent = ''; $('#album-form-wrap').hidden = true; newAlbumButton.setAttribute('aria-expanded', 'false'); newAlbumButton.focus(); };
      $('#album-form').onsubmit = async event => {
        event.preventDefault(); const form = event.currentTarget;
        if (!form.reportValidity() || form.dataset.submitting === 'true') return;
        const selected = Array.from(pickerSelected);
        form.querySelectorAll('[name="files"]:checked').forEach(input => { if (!selected.includes(input.value)) selected.push(input.value); });
        const newFiles = Array.from($('#album-upload-input')?.files || []);
        if (!selected.length && !newFiles.length) { $('#album-error').textContent = 'Upload at least one file or choose existing files for your album.'; $('#album-files').focus(); return; }
        const button = form.querySelector('button[type="submit"]');
        const statusEl = $('#album-upload-status');
        form.dataset.submitting = 'true'; button.disabled = true; button.textContent = newFiles.length ? 'Uploading files…' : 'Creating album…'; $('#album-error').textContent = '';
        try {
          if (newFiles.length) {
            const uploadedNames = await uploadFilesForAlbum(newFiles, msg => { if (statusEl) statusEl.textContent = msg; button.textContent = msg; });
            for (const n of uploadedNames) { if (!selected.includes(n)) selected.push(n); }
          }
          if (!selected.length) throw new Error('No files were uploaded successfully.');
          button.textContent = 'Creating album…';
          const body = new FormData(); body.append('reqtype', 'createalbum'); body.append('userhash', getCookie('userhash')); body.append('title', $('#album-title').value.trim()); body.append('desc', $('#album-desc').value.trim()); body.append('files', selected.join(' '));
          const response = await fetch('/user/api.php', { method: 'POST', body }); const result = await response.text();
          if (!response.ok) { $('#album-error').textContent = friendlyServerMessage(result, response) || 'The album could not be created. Check your details and try again.'; form.dataset.submitting = 'false'; button.disabled = false; button.innerHTML = `Create album ${icon('arrow', true)}`; return; }
          // Keep the frontend origin: /a/:short is served by this app and fetches
          // album data through the same-origin API rewrite.
          location.assign(new URL(result, location.origin).pathname);
        } catch (err) { $('#album-error').textContent = messageForError(err, 'The album could not be created. Check your details and try again.'); form.dataset.submitting = 'false'; button.disabled = false; button.innerHTML = `Create album ${icon('arrow', true)}`; }
      };
    } catch (error) { if (error.message !== 'Please sign in.') { const msg = messageForError(error, 'Could not load your albums. Please try again.'); $('#album-grid').innerHTML = `<div class="empty-state"><h3>We couldn't load your albums.</h3><p>${esc(msg)} Your albums have not been changed.</p><button class="button button-quiet" type="button" data-retry>Try again</button></div>`; $('#album-grid [data-retry]')?.addEventListener('click', () => location.reload()); } }
  }
  function getCookie(name) { return document.cookie.split('; ').find(cookie => cookie.startsWith(`${name}=`))?.split('=').slice(1).join('=') || ''; }
  // Upload one or more files using the existing chunked/large upload pipeline
  // and return their allocated server filenames so albums can attach them.
  async function uploadFilesForAlbum(fileList, onStatus) {
    const userhash = getCookie('userhash');
    const uploadedNames = [];
    const list = Array.from(fileList || []);
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      const total = Number(f.size) || 0;
      const trayId = `alb-${Date.now()}-${i}`;
      const started = performance.now();
      let lastReport = 0;
      updateTrayItem(trayId, { name: f.name, pct: 0, label: '0%' });
      const reportProgress = (sentOrPct, maybeTotal) => {
        const now = performance.now();
        if (now - lastReport < 120 && sentOrPct < (maybeTotal || total || 100)) return;
        lastReport = now;
        const sent = maybeTotal ? Number(sentOrPct) : (total > 0 && Number(sentOrPct) <= 100 ? (Number(sentOrPct) / 100) * total : Number(sentOrPct));
        const pct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : Math.min(100, Math.round(Number(sentOrPct) || 0));
        const elapsedSec = Math.max(0.25, (now - started) / 1000);
        const bps = sent / elapsedSec;
        const speed = bps > 0 ? `${(bps / 1048576).toFixed(1)} MB/s` : '';
        const remSec = bps > 0 && total > sent ? Math.ceil((total - sent) / bps) : 0;
        const eta = remSec > 0 ? (remSec >= 60 ? `${Math.floor(remSec / 60)}m ${remSec % 60}s` : `${remSec}s`) : '';
        const tail = [speed, eta ? `ETA ${eta}` : ''].filter(Boolean).join(' · ');
        updateTrayItem(trayId, { name: f.name, pct, label: `${pct}%${speed ? ` · ${speed}` : ''}` });
        if (onStatus) onStatus(`Uploading ${i + 1}/${list.length}: ${pct}%${tail ? ` (${tail})` : ''}`);
      };
      if (onStatus) onStatus(`Uploading ${i + 1}/${list.length}: 0% (${f.name})`);
      const useLarge = LARGE_UPLOADS && f.size > MAX_FILE_BYTES;
      activeUploadCount += 1;
      let url;
      try {
        if (useLarge) {
          url = await largeUpload(f, { userhash, onProgress: reportProgress });
        } else {
          const sha256 = await sha256File(f);
          const existing = findSession(f);
          const { session, job } = await chunkedUpload(f, {
            userhash, sha256, session: existing, onProgress: reportProgress,
          });
          if (session.url) {
            url = session.url;
            clearSession(f);
          } else {
            saveSession(f, session);
            if (job && job.status_url) {
              url = await pollJob(job.status_url, state => {
                if (onStatus) onStatus(`Uploading ${i + 1}/${list.length}: ${state === 'uploading' ? 'finishing' : 'processing'} (${f.name})`);
              });
            }
            clearSession(f);
          }
        }
      } catch (err) {
        if (err && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
          clearSession(f);
        }
        throw err;
      } finally {
        updateTrayItem(trayId, null);
        activeUploadCount = Math.max(0, activeUploadCount - 1);
      }
      const raw = String(url || '').trim();
      if (!raw) throw new Error('The upload did not return a file link. Please try again.');
      let name = '';
      try { name = new URL(raw, location.origin).pathname.split('/').pop(); }
      catch { name = raw.split('/').pop().split('?')[0]; }
      if (name) uploadedNames.push(name);
    }
    return uploadedNames;
  }
  // Deleting an album uses the plain API's deletealbum reqtype. Ownership is
  // checked server-side; on success the album, its links and the files it owns
  // (storage objects included) are removed, and the server's summary is
  // returned for the toast.
  async function requestDeleteAlbum(short) {
    const body = new FormData();
    body.append('reqtype', 'deletealbum');
    body.append('userhash', getCookie('userhash'));
    body.append('short', short);
    const response = await fetch('/user/api.php', { method: 'POST', body });
    const message = (await response.text()).trim();
    if (!response.ok) {
      const error = new Error(friendlyServerMessage(message, response) || 'The album could not be deleted. Try again.');
      error.status = response.status;
      throw error;
    }
    return message;
  }
  async function requestDeleteAlbums(shorts) {
    const body = new FormData();
    body.append('reqtype', 'deletealbums');
    body.append('userhash', getCookie('userhash'));
    body.append('shorts', shorts.join(' '));
    const response = await fetch('/user/api.php', { method: 'POST', body });
    const message = (await response.text()).trim();
    if (!response.ok) {
      const error = new Error(friendlyServerMessage(message, response) || 'The selected albums could not be deleted. Try again.');
      error.status = response.status;
      throw error;
    }
    return message;
  }
  async function requestDeleteFiles(names) {
    const body = new FormData();
    body.append('reqtype', 'deletefiles');
    body.append('userhash', getCookie('userhash'));
    body.append('files', names.join(' '));
    const response = await fetch('/user/api.php', { method: 'POST', body });
    const message = (await response.text()).trim();
    if (!response.ok) {
      const error = new Error(friendlyServerMessage(message, response) || 'The selected files could not be deleted. Try again.');
      error.status = response.status;
      throw error;
    }
    return message;
  }
  async function requestRemoveFromAlbum(short, names) {
    const body = new FormData();
    body.append('reqtype', 'removefromalbum');
    body.append('userhash', getCookie('userhash'));
    body.append('short', short);
    body.append('files', names.join(' '));
    const response = await fetch('/user/api.php', { method: 'POST', body });
    const message = (await response.text()).trim();
    if (!response.ok) {
      const error = new Error(friendlyServerMessage(message, response) || 'Could not remove files from the album. Try again.');
      error.status = response.status;
      throw error;
    }
    return message;
  }
  function parseRemovedCount(message) {
    const match = /Removed\s+(\d+)\s+file/i.exec(String(message || ''));
    return match ? Number(match[1]) : null;
  }

  // Follow a 202 job response until the background Discord upload finishes.
  // Each probe is time-bounded and transient failures are retried with backoff,
  // so a blip in the status endpoint cannot leave the UI spinning forever.
  async function pollJob(statusUrl, onUpdate, signal) {
    const deadline = Date.now() + 5 * 60 * 1000;
    let failures = 0;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('Upload cancelled.');
      await new Promise(resolve => setTimeout(resolve, 700 + failures * 600));
      if (signal?.aborted) throw new Error('Upload cancelled.');
      let response;
      try {
        const probeSignal = signal && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
          : AbortSignal.timeout(15_000);
        response = await fetch(statusUrl, { cache: 'no-store', signal: probeSignal });
      } catch {
        if (signal?.aborted) throw new Error('Upload cancelled.');
        if (++failures >= 5) throw new Error(SERVER_UNREACHABLE_MESSAGE);
        continue;
      }
      if (response.status === 404) throw new Error('We lost track of this upload. Please upload the file again.');
      if (!response.ok) {
        if (++failures >= 5) {
          const body = (await response.text().catch(() => '')).trim();
          throw new Error(friendlyServerMessage(body, response) || 'Could not check the upload status. Please try again.');
        }
        continue;
      }
      let job;
      try { job = await response.json(); }
      catch {
        if (++failures >= 5) throw new Error(UNEXPECTED_RESPONSE_MESSAGE);
        continue;
      }
      failures = 0;
      if (job.status === 'ready' && job.url) return job.url;
      if (job.status === 'failed' || job.status === 'dead') {
        throw new Error(job.error || 'The upload could not be completed. Please try again.');
      }
      onUpdate?.(job.status, job.attempts);
    }
    throw new Error('This upload is taking longer than expected. Your file may still finish in the background — refresh My files in a moment.');
  }
  async function copyText(text) {
    try {
      try { await navigator.clipboard.writeText(text); }
      catch {
        const field = document.createElement('textarea'); field.value = text; field.setAttribute('readonly', '');
        field.style.position = 'fixed'; field.style.opacity = '0'; document.body.append(field); field.select();
        const copied = document.execCommand('copy'); field.remove();
        if (!copied) throw new Error('Clipboard unavailable');
      }
      toast('Link copied. Ready to share.');
      return true;
    } catch {
      toast("Couldn't copy automatically. Select the link and copy it manually.", 'error');
      return false;
    }
  }
  // BatchUI owns the small amount of DOM wiring so it can be unit-tested.
  const batchUI = window.BatchUI;
  function wireBatchActions(root, items, queue) {
    if (!batchUI) return;
    batchUI.wire(root, {
      onCancel: () => queue?.cancel(),
      onCopy: () => {
        const links = batchUI.batchLinks(items);
        if (links.length) copyText(links.join('\n'));
        else toast('No completed links to copy yet.', 'error');
      },
      onCsv: () => {
        const csv = batchUI.batchCsv(items);
        if (!csv) { toast('No completed links to export yet.', 'error'); return; }
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
        const a = document.createElement('a'); a.href = url; a.download = 'mewpocket-uploads.csv'; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      },
    });
  }
  let toastTimer;
  function toast(message, kind = 'success') {
    $('.toast')?.remove(); clearTimeout(toastTimer);
    const node = document.createElement('div'); node.className = 'toast'; node.dataset.kind = kind; node.setAttribute('role', kind === 'error' ? 'alert' : 'status'); node.textContent = message; document.body.append(node);
    toastTimer = setTimeout(() => node.remove(), 3400);
  }

  function batchSummary(stats) {
    return [stats.done && stats.done + ' uploaded', stats.failed && stats.failed + ' failed',
      stats.cancelled && stats.cancelled + ' cancelled'].filter(Boolean).join(' · ');
  }

  // Keep controls mounted while bytes change so keyboard focus survives progress events.
  function batchView(root, status, progress, bar, retry) {
    let rows;
    return (stats, items, queue) => {
      if (!queue) return; // add() emits before the caller has the queue
      if (!rows) {
        root.innerHTML = batchUI.actionsMarkup() + '<ul class="batch-list" aria-label="Upload queue"></ul>';
        wireBatchActions(root, items, queue);
        rows = items.map(item => {
          const row = document.createElement('li');
          row.className = 'pocket-item';
          row.innerHTML = '<div><strong></strong><small></small></div><button type="button"></button><progress max="100" aria-hidden="true"></progress>';
          $('strong', row).textContent = item.label;
          $('ul', root).append(row);
          const action = $('button', row);
          action.onclick = () => {
            if (item.status === 'done') copyText(item.url);
            else if (['failed','cancelled'].includes(item.status)) retry?.(item.file);
            else queue.cancelItem(item.id);
          };
          return { row, action, detail: $('small', row), meter: $('progress', row) };
        });
      }
      const active = stats.queued + stats.uploading + stats.processing;
      const summary = active ? (stats.processing === active ? 'Saving files…' : 'Uploading ' + active + ' of ' + stats.total + ' · ' + stats.percent + '%') : batchSummary(stats);
      if (status.textContent !== summary) status.textContent = summary;
      status.dataset.kind = stats.failed ? 'error' : '';
      progress.hidden = !active;
      progress.setAttribute('aria-valuenow', String(stats.percent));
      bar.style.transform = 'scaleX(' + stats.percent / 100 + ')';
      $('[data-cancel-upload]', root).hidden = !active;
      for (const el of $$('[data-batch-copy], [data-batch-csv]', root)) {
        el.disabled = !stats.done;
        el.hidden = !active && !stats.done;
      }
      items.forEach((item, i) => {
        const {row, action, detail, meter} = rows[i];
        const state = item.status;
        const canRetry = state === 'cancelled' || state === 'failed';
        row.dataset.status = state;
        const text = state === 'done' ? 'Uploaded · ' + formatBytes(item.total)
          : state === 'failed' ? item.error || 'Failed'
          : state === 'cancelled' ? 'Cancelled'
          : state === 'processing' ? 'Saving…'
          : state === 'uploading' ? formatBytes(item.sent) + ' of ' + formatBytes(item.total)
          : item.attempts ? 'Retrying…' : 'Waiting…';
        if (detail.textContent !== text) detail.textContent = text;
        meter.hidden = state !== 'uploading';
        meter.value = item.total ? item.sent / item.total * 100 : 0;
        const label = state === 'done' ? 'Copy link' : canRetry ? 'Retry' : 'Cancel';
        if (action.textContent !== label) {
          action.textContent = label;
          action.setAttribute('aria-label', label + ' · ' + item.label);
        }
        action.hidden = canRetry && !retry;
        action.disabled = canRetry && !!active;
      });
    };
  }

  function initUpload() {
    const input = $('#file-input');
    if (!input) return;
    const filePanel = $('#panel-file'), urlPanel = $('#url-form');
    const urlTab = $('#tab-url'), fileTab = $('#tab-file-return');
    const status = $('#upload-status'), result = $('#upload-result');
    const progress = $('#progress-track'), bar = $('#progress-bar'), fileName = $('#file-name');
    const dropzone = $('#dropzone'), expiry = $('#expiry'), recent = $('.pocket-recent');
    const signedIn = !!getCookie('userhash');
    let uploadBusy = false;
    const waiting = [];
    let maxBatch = Infinity;
    let time = null;
    const historyKey = 'mewpocket.links.' + (signedIn ? 'member' : 'guest');
    let links = [];
    try {
      const saved = JSON.parse(sessionStorage.getItem(historyKey));
      if (Array.isArray(saved)) links = saved.filter(entry => entry && /^https?:\/\//i.test(entry.url));
    } catch { /* session storage unavailable */ }
    function renderLinks() {
      recent.hidden = !links.length;
      $('ul', recent).replaceChildren(...links.map(entry => {
        const row = document.createElement('li');
        row.className = 'pocket-item';
        row.innerHTML = '<div><a target="_blank" rel="noopener"></a><small></small></div><button type="button">Copy link</button>';
        const link = $('a', row);
        link.href = entry.url;
        link.textContent = entry.name;
        $('small', row).textContent = entry.url + (entry.time ? ' · ' + entry.time + ' link' : '');
        $('button', row).onclick = () => copyText(entry.url);
        return row;
      }));
    }
    function remember(entries) {
      const byURL = new Map();
      for (const entry of [...entries, ...links]) {
        if (/^https?:\/\//i.test(entry.url) && !byURL.has(entry.url)) byURL.set(entry.url, entry);
      }
      links = [...byURL.values()].slice(0, 30);
      try { sessionStorage.setItem(historyKey, JSON.stringify(links)); } catch { /* in-memory only */ }
      renderLinks();
    }
    $('#clear-recent').onclick = () => { links = []; remember([]); };
    renderLinks();

    function sharingHint() {
      $('#sharing-hint').textContent = expiry.value
        ? 'Anyone with the link can open the file for ' + expiry.selectedOptions[0].text + '.'
        : 'Anyone with the link can open the file. ' + (signedIn ? 'Manage it in My files.' : 'Sign in before uploading to manage it later.');
    }
    expiry.onchange = sharingHint;
    sharingHint();
    uploadConfig.then(cfg => {
      if (!input.isConnected) return;
      maxBatch = Number(cfg?.maxBatchFiles) || Infinity;
      $('#limit-hint').textContent = cfg ? (signedIn ? formatBytes(MAX_UPLOAD_BYTES) + ' per file' : uploadLimitHint())
        : 'Could not check limits. Using the default 20 MB limit.';
      if (signedIn) $('#storage-options').innerHTML = visibilitySelectMarkup();
    });
    function switchSource(url) {
      filePanel.hidden = url;
      urlPanel.hidden = !url;
      urlTab.setAttribute('aria-expanded', String(url));
      $('#storage-options').hidden = url;
      (url ? $('#file-url') : input).focus();
    }
    urlTab.onclick = () => switchSource(true);
    fileTab.onclick = () => switchSource(false);
    function setStatus(message, kind = '') {
      if (status.textContent !== message) status.textContent = message;
      status.dataset.kind = kind;
    }
    function busy(value) {
      uploadBusy = value;
      foregroundUploads += value ? 1 : -1;
      input.disabled = expiry.disabled = urlTab.disabled = fileTab.disabled = value;
      for (const field of $$('input,button', urlPanel)) field.disabled = value;
      const storage = $('#storage-visibility');
      if (storage) storage.disabled = value;
      dropzone.classList.toggle('is-uploading', value);
      dropzone.setAttribute('aria-busy', String(value));
      if (value) {
        time = expiry.value || null;
        result.replaceChildren();
        progress.hidden = true;
        fileName.textContent = '';
      } else if (waiting.length) {
        const next = waiting.shift();
        queueMicrotask(() => pickFiles(next));
      }
    }
    function complete(url, name) {
      if (!/^https?:\/\//i.test(url)) throw new Error(UNEXPECTED_RESPONSE_MESSAGE);
      result.replaceChildren();
      progress.hidden = true;
      setStatus(time ? 'Uploaded · Link expires in ' + expiry.selectedOptions[0].text + '.' : 'Upload complete.', 'success');
      remember([{url, name, time}]);
    }
    async function batch(files) {
      busy(true);
      fileName.textContent = files.length + ' files selected';
      let queue;
      const render = batchView(result, status, progress, bar, file => pickFiles([file]));
      try {
        await batchUploadFiles(files, {
          userhash: getCookie('userhash'), time, persistHistory: false,
          onQueue: q => { queue = q; },
          onUpdate: (stats, items) => render(stats, items, queue),
        });
        const stats = queue.stats;
        setStatus(batchSummary(stats) + (time && stats.done ? ' · Expires in ' + expiry.selectedOptions[0].text : ''), stats.failed ? 'error' : stats.cancelled ? '' : 'success');
        remember(queue.items.filter(item => item.status === 'done').map(item => ({ name: item.label, url: item.url, time })));
        // The recent list already has a copy action for each successful upload.
        if (stats.done === stats.total && stats.total <= links.length && !result.contains(document.activeElement)) {
          $('.batch-list', result).hidden = true;
        }
      } catch (err) { setStatus(messageForError(err, 'Could not upload files.'), 'error'); }
      finally { busy(false); }
    }
    function upload(file) {
      const useLarge = LARGE_UPLOADS && file.size > MAX_FILE_BYTES;
      busy(true);
      fileName.textContent = file.name; result.innerHTML = ''; setStatus('Uploading…');
      input.value = '';
      const controller = new AbortController();

      result.innerHTML = '<button class="button button-quiet button-small" type="button" data-cancel-upload>Cancel upload</button>';
      result.querySelector('[data-cancel-upload]').onclick = () => controller.abort();
      const meter = progress && bar
        ? createProgressMeter({ track: progress, bar, setStatus: text => setStatus(text), label: 'Uploading' })
        : null;
      if (progress) { progress.hidden = false; bar.style.transform = 'scaleX(0)'; progress.setAttribute('aria-valuenow', '0'); }
      meter?.setPhase('preparing');
      (async () => {
        try {
          let url;
          if (useLarge) {
            meter?.setPhase('uploading');
            url = await largeUpload(file, {
              userhash: getCookie('userhash'),
              // Expiry applies to large temporary uploads too.
              time,
              signal: controller.signal,
              onProgress: (sent, total) => meter?.update(sent, total),
              onAck: bytes => meter?.ack(bytes),
            });
            meter?.setPhase('finalizing');
          } else {
            meter?.setPhase('hashing');
            const sha256 = await sha256File(file);
            const existing = findSession(file, time);
            meter?.setPhase('uploading');
            const { session, job } = await chunkedUpload(file, {
              userhash: !time ? getCookie('userhash') : null,
              time,
              sha256, session: existing,
              signal: controller.signal,
              onProgress: (sent, total) => meter?.update(sent, total),
              onAck: bytes => meter?.ack(bytes),
            });
            meter?.setPhase('finalizing');
            if (session.url) {
              url = session.url;
              clearSession(file);
            } else {
              saveSession(file, session, time);
              meter?.setPhase('processing');
              url = await pollJob(job.status_url, state => meter?.setPhase(state === 'uploading' ? 'finalizing' : 'processing'), controller.signal);
              clearSession(file);
            }
          }
          meter?.stop();
          complete(url, file.name);
          status.textContent += embedHint(file);
        } catch (error) {
          meter?.stop();
          progress.hidden = true;
          progress.classList.remove('is-indeterminate');
          setStatus(controller.signal.aborted ? 'Upload cancelled.' : messageForError(error, 'The upload could not be completed.'), 'error');
          result.innerHTML = '<button class="button" type="button">Retry</button>';
          $('button', result).onclick = () => pickFiles([file]);
        } finally { busy(false); }
      })();
    }
    async function pickFiles(list) {
      const files = Array.from(list || []);
      input.value = '';
      if (!files.length) return;
      await uploadConfig;
      if (uploadBusy) {
        waiting.push(files);
        toast('Added to the upload queue.');
        return;
      }
      if (files.length > maxBatch) {
        setStatus('Choose up to ' + maxBatch + ' files at a time.', 'error');
        return;
      }
      const valid = [], errors = [];
      for (const file of files) {
        if (file.size > MAX_UPLOAD_BYTES) errors.push(tooLargeMessage(file.name));
        else if (!signedIn && file.size > MAX_FILE_BYTES) errors.push(file.name + ': ' + needsAccountMessage());
        else valid.push(file);
      }
      if (errors.length) {
        // Invalid entries need a decision. Keep any later drops in the same review.
        if (waiting.length) return pickFiles([...files, ...waiting.splice(0).flat()]);
        result.replaceChildren();
        fileName.textContent = '';
        setStatus(errors.join(' '), 'error');
        if (valid.length) {
          const proceed = document.createElement('button');
          proceed.className = 'button';
          proceed.textContent = 'Upload ' + valid.length + ' valid file' + (valid.length === 1 ? '' : 's');
          proceed.onclick = () => pickFiles(valid);
          result.append(proceed);
        }
        return;
      }
      if (valid.length === 1) upload(valid[0]);
      else batch(valid);
    }
    input.onchange = () => pickFiles(input.files);
    for (const type of ['dragenter','dragover','dragleave','drop']) {
      dropzone.addEventListener(type, event => {
        event.preventDefault();
        dropzone.classList.toggle('is-dragging', type === 'dragenter' || type === 'dragover');
        if (type === 'drop') pickFiles(event.dataTransfer.files);
      });
    }
    document.onpaste = event => {
      if (!input.isConnected || filePanel.hidden || !event.clipboardData?.files.length ||
          event.target.closest('input:not([type=file]),textarea,[contenteditable]')) return;
      event.preventDefault();
      pickFiles(event.clipboardData.files);
    };
    urlPanel.addEventListener('submit', async event => {
      event.preventDefault();
      const field = $('#file-url');
      if (uploadBusy || !field.reportValidity()) return;
      const source = new URL(field.value);
      if (!['http:', 'https:'].includes(source.protocol)) { setStatus('Use an HTTP or HTTPS link.', 'error'); return; }
      busy(true);
      setStatus('Fetching file…');
      const body = new FormData();
      body.append('reqtype', 'urlupload');
      body.append('url', field.value);
      if (time) body.append('time', time);
      else if (signedIn) body.append('userhash', getCookie('userhash'));
      try {
        const response = await fetch(time ? '/litterbox/api.php' : '/user/api.php', {
          method: 'POST', body, headers: { 'X-MewPocket-Async': '1', 'X-Catbox-Async': '1' },
          signal: AbortSignal.timeout(5 * 60 * 1000),
        });
        let output = (await response.text()).trim();
        if (!response.ok) { setStatus(friendlyServerMessage(output, response) || 'Could not fetch that URL.', 'error'); return; }
        if (response.status === 202) {
          const job = JSON.parse(output);
          setStatus('Queued for upload…');
          output = await pollJob(job.status_url, state => setStatus(state === 'uploading' ? 'Saving file…' : 'Queued for upload…'));
        }
        complete(output, source.pathname.split('/').pop() || source.hostname);
        field.value = '';
      } catch (err) { setStatus(messageForError(err, 'Could not fetch that URL.'), 'error'); }
      finally { busy(false); }
    });
  }

  function initAuth() {
    const form = $('#auth-form'); if (!form) return;
    form.addEventListener('submit', async event => {
      event.preventDefault(); if (!form.reportValidity() || form.dataset.submitting === 'true') return; form.dataset.submitting = 'true';
      const mode = form.dataset.mode; const button = form.querySelector('button[type="submit"]'); const error = $('#auth-error');
      const previous = button.innerHTML; button.disabled = true; button.textContent = mode === 'login' ? 'Signing in…' : mode === 'register' ? 'Making your account…' : 'Working…'; error.textContent = '';
      const body = new URLSearchParams(new FormData(form)); const endpoint = mode === 'login' ? '/user/dologin.php' : mode === 'register' ? '/user/doregister.php' : '/user/reset_password.php';
      let navigating = false;
      try {
        const response = await fetch(endpoint, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
        const message = await response.text();
        if (!response.ok) { error.textContent = friendlyServerMessage(message, response) || 'That request could not be completed. Please try again.'; return; }
        if (mode === 'forgot') { error.style.color = 'var(--color-green)'; error.textContent = message; button.disabled = false; button.innerHTML = previous; return; }
        try { sessionStorage.removeItem('mewpocket.links.member'); } catch {}
        navigating = true;
        location.assign('/user/index.php');
      } catch (err) { error.textContent = messageForError(err, 'That request could not be completed. Please try again.'); }
      finally { form.dataset.submitting = 'false'; if (!navigating && button.disabled) { button.disabled = false; button.innerHTML = previous; } }
    });
  }
  /* ----------------------------- API tokens ----------------------------- */
  // Personal tokens for ShareX / scripts, managed on the Tools page. The
  // plaintext is returned once by POST /api/tokens and never stored.
  function sharexConfig(endpoint, token) {
    return {
      Version: '15.0.0',
      Name: 'Mew Pocket',
      DestinationType: 'ImageUploader, TextUploader, FileUploader',
      RequestMethod: 'POST',
      RequestURL: endpoint,
      Headers: { Authorization: `Bearer ${token}` },
      Body: 'MultipartFormData',
      Arguments: { reqtype: 'fileupload' },
      FileFormName: 'fileToUpload',
      URL: '$response$',
      ErrorMessage: '$response$',
    };
  }

  function tokenSnippets(endpoint, token) {
    const key = token || 'mwp_YOUR_TOKEN';
    const curl = `curl -F "reqtype=fileupload" \\\n  -F "fileToUpload=@screenshot.png" \\\n  -H "Authorization: Bearer ${key}" \\\n  ${endpoint}`;
    const powershell = `curl.exe -F "reqtype=fileupload" -F "fileToUpload=@screenshot.png" \`\n  -H "Authorization: Bearer ${key}" ${endpoint}`;
    const block = (title, code) => `<div class="token-snippet"><div class="token-snippet-head"><span>${title}</span><button class="token-copy button button-quiet" type="button">Copy</button></div><pre tabindex="0" aria-label="${title} upload example"><code>${esc(code)}</code></pre></div>`;
    return `<div class="token-snippets">${block('curl', curl)}${block('PowerShell', powershell)}<p class="field-hint">ShareX: create a token, download the <code>.sxcu</code> file, then open <strong>Destinations → Custom uploader settings → Import</strong> in ShareX. Any Mew Pocket-compatible client also works — point it at <code>${esc(endpoint)}</code> and send the token as <code>Authorization: Bearer …</code>.</p></div>`;
  }

  function initToolsPage() {
    const collection = $('#art-collection');
    if (collection) {
      collection.value = artworkCollection();
      collection.onchange = () => {
        try { localStorage.setItem('mewpocket.artwork', collection.value); }
        catch {
          collection.value = artworkCollection();
          toast('Could not save the artwork preference in this browser.', 'error');
          return;
        }
        mountArtworks();
        toast('Corner artwork updated.');
      };
    }
    const mount = $('#api-token-tools');
    if (!mount) return;
    const endpoint = `${location.origin}/user/api.php`;
    const copyText = async (text, button) => {
      try {
        await navigator.clipboard.writeText(text);
        toast('Copied.');
        if (button) {
          const old = button.textContent;
          button.textContent = 'Copied';
          setTimeout(() => { if (button.isConnected) button.textContent = old; }, 1400);
        }
      } catch {
        toast('Could not copy automatically — select the text and copy it manually.', 'error');
      }
    };
    const wireSnippets = root => {
      $$('.token-copy', root).forEach(button => button.addEventListener('click', () => {
        const code = button.closest('.token-snippet')?.querySelector('code');
        if (code) copyText(code.textContent, button);
      }));
    };
    const renderSignedOut = () => {
      mount.dataset.state = 'signed-out';
      mount.innerHTML = `<div class="token-card"><p><strong>Sign in to create a personal API token.</strong> Anonymous uploads still work for small files with <code>reqtype=fileupload</code>; a token attaches uploads to your account and unlocks larger files.</p><p><a class="button button-dark" href="/user/login.php">Sign in</a></p></div>${tokenSnippets(endpoint, null)}`;
      wireSnippets(mount);
    };
    const renderSignedIn = (initialTokens, limit) => {
      mount.dataset.state = 'signed-in';
      mount.innerHTML = `<div class="token-card">
        <form class="token-create" id="token-create-form" novalidate>
          <label class="field-label" for="token-label">Token label</label>
          <div class="token-create-row"><input class="field" id="token-label" name="label" maxlength="60" placeholder="ShareX on desktop" autocomplete="off"><button class="button button-dark" type="submit">Create token</button></div>
          <small class="field-hint">Up to ${esc(String(limit || 20))} tokens. Give each one a name you will recognize later.</small>
        </form>
        <div id="token-reveal" class="token-reveal" hidden></div>
        <h3 class="token-subhead">Your tokens</h3>
        <ul class="token-list" id="token-list"></ul>
      </div>
      <div id="token-snippets-slot">${tokenSnippets(endpoint, null)}</div>`;
      wireSnippets(mount);
      const list = $('#token-list');
      const renderTokens = tokens => {
        if (!list) return;
        if (!tokens.length) { list.innerHTML = '<li class="token-empty muted">No tokens yet.</li>'; return; }
        list.innerHTML = tokens.map(token => `<li class="token-row" data-token-row="${esc(String(token.id))}"><div class="token-meta"><strong>${esc(token.label || 'API token')}</strong><span class="muted"><code>${esc(token.prefix)}…</code> · created ${esc(dateShort(token.createdAt))} · ${token.lastUsedAt ? `last used ${esc(dateShort(token.lastUsedAt))}` : 'never used'}</span></div><button class="button button-quiet" type="button" data-revoke-token="${esc(String(token.id))}">Revoke</button></li>`).join('');
        $$('[data-revoke-token]', list).forEach(button => button.addEventListener('click', async () => {
          if (!window.confirm('Revoke this token? Anything using it will stop working immediately.')) return;
          button.disabled = true;
          try {
            const response = await fetch(`/api/tokens/${encodeURIComponent(button.dataset.revokeToken)}`, { method: 'DELETE' });
            const body = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(body.error || 'Could not revoke the token.');
            toast('Token revoked.');
            const reveal = $('#token-reveal');
            if (reveal && reveal.dataset.tokenId === button.dataset.revokeToken) {
              reveal.hidden = true; reveal.innerHTML = ''; delete reveal.dataset.tokenId;
              const slot = $('#token-snippets-slot'); if (slot) { slot.innerHTML = tokenSnippets(endpoint, null); wireSnippets(slot); }
            }
            await reload();
          } catch (error) {
            toast(messageForError(error, 'Could not revoke the token.'), 'error');
            if (button.isConnected) button.disabled = false;
          }
        }));
      };
      const reload = async () => {
        try {
          const response = await fetch('/api/tokens', { headers: { accept: 'application/json' }, cache: 'no-store' });
          if (response.status === 401) { renderSignedOut(); return; }
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || 'Could not load API tokens.');
          renderTokens(data.tokens || []);
        } catch (error) {
          toast(messageForError(error, 'Could not load API tokens.'), 'error');
        }
      };
      const showReveal = (created, activeEndpoint) => {
        const reveal = $('#token-reveal');
        if (!reveal) return;
        reveal.dataset.tokenId = String(created.id);
        reveal.hidden = false;
        reveal.innerHTML = `<div class="token-reveal-card"><p><strong>Copy this token now.</strong> It is shown only once; if you lose it, revoke it and create another.</p><div class="token-value-row"><code id="token-value">${esc(created.token)}</code><button class="button button-quiet" type="button" id="token-copy-value">Copy</button><a class="button button-dark" id="token-sharex" download="MewPocket.sxcu" href="#">Download ShareX config (.sxcu)</a></div><small class="field-hint">Then import the file in ShareX: Destinations → Custom uploader settings → Import.</small></div>`;
        $('#token-copy-value')?.addEventListener('click', () => copyText(created.token, $('#token-copy-value')));
        const link = $('#token-sharex');
        if (link) {
          const blob = new Blob([JSON.stringify(sharexConfig(activeEndpoint, created.token), null, 2)], { type: 'application/json' });
          link.href = URL.createObjectURL(blob);
        }
        const slot = $('#token-snippets-slot');
        if (slot) { slot.innerHTML = tokenSnippets(activeEndpoint, created.token); wireSnippets(slot); }
        reveal.scrollIntoView({ block: 'nearest' });
      };
      renderTokens(initialTokens);
      const form = $('#token-create-form');
      form?.addEventListener('submit', async event => {
        event.preventDefault();
        const button = form.querySelector('button[type="submit"]');
        if (!button || button.disabled) return;
        button.disabled = true;
        try {
          const response = await fetch('/api/tokens', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ label: $('#token-label')?.value || '' }),
          });
          const body = await response.json().catch(() => ({}));
          if (response.status === 401) { renderSignedOut(); return; }
          if (!response.ok) throw new Error(body.error || 'Could not create the token.');
          showReveal(body, body.endpoint || endpoint);
          if ($('#token-label')) $('#token-label').value = '';
          await reload();
        } catch (error) {
          toast(messageForError(error, 'Could not create the token.'), 'error');
        } finally {
          if (button.isConnected) button.disabled = false;
        }
      });
    };
    (async () => {
      // The userhash cookie is only set for a signed-in account. Avoid a
      // guaranteed 401 console error (and wasted request) when signed out.
      if (!getCookie('userhash')) { renderSignedOut(); return; }
      try {
        const response = await fetch('/api/tokens', { headers: { accept: 'application/json' }, cache: 'no-store' });
        if (response.status === 401) { renderSignedOut(); return; }
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Could not load API tokens.');
        renderSignedIn(data.tokens || [], data.limit);
      } catch (error) {
        mount.dataset.state = 'error';
        mount.innerHTML = `<div class="token-card"><p class="muted">${esc(messageForError(error, 'Could not load API token options.'))}</p></div>`;
      }
    })();
  }

  function initContact() {
    const form = $('#contact-form'); if (!form) return;
    // Cloudflare Turnstile (free plan): human check on the public contact
    // endpoint. The server enforces it whenever TURNSTILE_SECRET_KEY is set;
    // without the widget the form still works for self-hosted instances that
    // have not configured the secret.
    if (form.querySelector('.cf-turnstile')) {
      if (window.turnstile) {
        window.turnstile.render(form.querySelector('.cf-turnstile'));
      } else {
        const script = document.createElement('script');
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
        script.async = true;
        document.head.appendChild(script);
      }
    }
    form.addEventListener('submit', async event => {
      event.preventDefault(); if (!form.reportValidity() || form.dataset.submitting === 'true') return; form.dataset.submitting = 'true'; const status = $('#contact-status'); const button = form.querySelector('button'); button.disabled = true; status.textContent = 'Saving your message…'; status.setAttribute('role', 'status');
      try {
        const response = await fetch('/do_contact.php', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(new FormData(form)) });
        const message = await response.text(); status.textContent = response.ok ? message : (friendlyServerMessage(message, response) || message); status.dataset.kind = response.ok ? 'success' : 'error'; status.setAttribute('role', response.ok ? 'status' : 'alert');
        if (response.ok) { form.reset(); try { window.turnstile && window.turnstile.reset(); } catch { /* widget already fresh */ } }
      } catch (err) { status.textContent = messageForError(err, 'Could not save your message. Please try again.'); status.dataset.kind = 'error'; status.setAttribute('role', 'alert'); }
      finally { form.dataset.submitting = 'false'; button.disabled = false; }
    });
  }
  function fileExtBadge(file) {
    const raw = String((file && (file.originalName || file.name)) || '');
    const dot = raw.lastIndexOf('.');
    if (dot > -1 && dot < raw.length - 1) return raw.slice(dot + 1).toUpperCase().slice(0, 6);
    const mime = String((file && file.mime) || '');
    if (mime.includes('/')) return mime.split('/')[1].replace(/^x-/, '').toUpperCase().slice(0, 6);
    return 'FILE';
  }

  function formatAlbumSize(bytes) {
    const num = Number(bytes) || 0;
    if (num >= 1024 ** 3) return `${(num / 1024 ** 3).toFixed(2)} GB`;
    if (num >= 1024 ** 2) return `${(num / 1024 ** 2).toFixed(1)} MB`;
    if (num >= 1024) return `${Math.round(num / 1024)} KB`;
    return `${num} B`;
  }

  async function initAlbum() {
    const short = path.replace(/\/+$/, '').split('/').pop();
    const albumShareUrl = `${location.origin}/a/${encodeURIComponent(short)}`;
    const backHref = /(?:^|;\s*)userhash=[^;]+/.test(document.cookie) ? '/user/albums.php' : '/';
    const backLabel = backHref === '/user/albums.php' ? 'Albums' : 'Mew Pocket';

    // Immediate layout-matching skeleton so cold loads never flash blank.
    app.innerHTML = `<div class="album-shell">${header()}<main id="main" class="wrap album-page" aria-busy="true">
      <div class="album-hero album-skeleton-hero" aria-hidden="true">
        <div class="skel skel-line skel-sm"></div>
        <div class="skel skel-line skel-lg"></div>
        <div class="skel skel-line skel-md"></div>
      </div>
      <div class="album-grid-view" aria-hidden="true">
        ${Array.from({ length: 6 }, () => `<div class="album-item album-skeleton-card"><div class="skel skel-media"></div><div class="album-item-footer"><div class="skel skel-line skel-md"></div></div></div>`).join('')}
      </div>
    </main>${footer()}</div>`;
    syncRenderedTheme();

    try {
      const response = await fetch(`/api/albums/${encodeURIComponent(short)}`, { cache: 'default' });
      if (!response.ok) {
        const body = (await response.text()).trim();
        throw new Error(response.status === 404
          ? 'This album may have been deleted, or the link might be mistyped.'
          : (friendlyServerMessage(body, response) || 'This album could not be loaded right now.'));
      }
      let data; try { data = await response.json(); } catch { throw new Error(UNEXPECTED_RESPONSE_MESSAGE); }
      document.title = `${data.album.title} · Mew Pocket`;
      const owned = Boolean(data.album.owned);
      const albumFiles = Array.isArray(data.files) ? data.files : [];
      data.files = albumFiles;
      // Preserve original album position for "Album order" sorting.
      const orderIndex = new Map(albumFiles.map((file, idx) => [file.name, idx]));
      const durations = new Map();
      let activeType = 'all';
      let activeQuery = '';
      let activeSort = 'order';
      let lightboxOpener = null;
      let lightboxName = null;

      const ALBUM_PAGE_SIZES = [12, 24, 48, 96];
      let albumPerPage = (() => {
        try {
          const urlPer = parseInt(new URLSearchParams(window.location.search).get('per'), 10);
          if (ALBUM_PAGE_SIZES.includes(urlPer)) return urlPer;
        } catch { /* ignore */ }
        try {
          const saved = parseInt(localStorage.getItem('mwp_album_per_page'), 10);
          if (ALBUM_PAGE_SIZES.includes(saved)) return saved;
        } catch { /* ignore */ }
        return 24;
      })();
      let albumPage = (() => {
        try {
          const p = parseInt(new URLSearchParams(window.location.search).get('page'), 10);
          return Number.isFinite(p) && p > 0 ? p : 1;
        } catch { return 1; }
      })();
      const syncAlbumUrl = () => {
        try {
          const url = new URL(window.location.href);
          if (albumPage > 1) url.searchParams.set('page', String(albumPage));
          else url.searchParams.delete('page');
          if (albumPerPage !== 24) url.searchParams.set('per', String(albumPerPage));
          else url.searchParams.delete('per');
          window.history.replaceState(null, '', url.pathname + url.search + url.hash);
        } catch { /* ignore */ }
      };
      const resetGalleryPaging = () => { albumPage = 1; syncAlbumUrl(); };
      const countByKind = () => {
        const counts = { all: data.files.length, video: 0, image: 0, file: 0, totalBytes: 0 };
        for (const f of data.files) {
          const kind = mediaKind(f);
          if (kind === 'video') counts.video += 1;
          else if (kind === 'image') counts.image += 1;
          else counts.file += 1;
          counts.totalBytes += Number(f.size) || 0;
        }
        return counts;
      };

      const metaSummaryText = () => {
        const c = countByKind();
        if (!c.all) return 'Empty album';
        const parts = [`${c.all} item${c.all === 1 ? '' : 's'}`];
        if (c.totalBytes > 0) parts.push(formatAlbumSize(c.totalBytes));
        const breakdown = [];
        if (c.video) breakdown.push(`${c.video} video${c.video === 1 ? '' : 's'}`);
        if (c.image) breakdown.push(`${c.image} image${c.image === 1 ? '' : 's'}`);
        if (c.file) breakdown.push(`${c.file} file${c.file === 1 ? '' : 's'}`);
        if (breakdown.length) parts.push(breakdown.join(', '));
        return parts.join(' · ');
      };

      const filteredFiles = () => {
        const q = activeQuery.trim().toLowerCase();
        const list = data.files.filter(file => {
          if (activeType !== 'all' && mediaKind(file) !== activeType) return false;
          if (q) {
            const hay = `${file.originalName || ''} ${file.name || ''}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
        if (activeSort === 'name') {
          list.sort((a, b) => String(a.originalName || a.name).localeCompare(String(b.originalName || b.name), undefined, { sensitivity: 'base' }));
        } else if (activeSort === 'size-desc') {
          list.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
        } else if (activeSort === 'size-asc') {
          list.sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0));
        } else {
          list.sort((a, b) => (orderIndex.get(a.name) ?? 0) - (orderIndex.get(b.name) ?? 0));
        }
        return list;
      };

      const renderAlbumFileCard = file => {
        const kind = mediaKind(file);
        // Videos always open the dedicated watch page; albums never host a
        // player of their own.
        const watchHref = kind === 'video' ? `/watch/${encodeURIComponent(file.name)}` : '';
        const ext = fileExtBadge(file);
        const sizeLabel = Number(file.size) > 0 ? formatAlbumSize(file.size) : '';
        const knownDur = durations.get(file.name);
        const metaParts = [ext, sizeLabel, knownDur ? formatDuration(knownDur) : ''].filter(Boolean);
        const selectControl = owned
          ? `<label class="album-item-select" title="Select item (Shift-click for a range)"><input type="checkbox" data-select-album-file value="${esc(file.name)}" aria-label="Select ${esc(file.originalName)}"></label>`
          : '';
        const deleteControl = owned
          ? `<button class="album-item-btn album-item-delete" type="button" data-delete-album-file="${esc(file.name)}" aria-label="Delete ${esc(file.originalName)}" title="Delete permanently">${icon('trash', true)}</button>`
          : '';
        const badgeMarkup = `<span class="album-item-badge" aria-hidden="true">${esc(kind === 'video' ? (knownDur ? formatDuration(knownDur) : ext) : ext)}</span>`;

        let stageMarkup = '';
        if (kind === 'video') {
          // Album cards never build a player: a sheet tile stands in for the
          // poster and the link opens the dedicated watch page. The stream and
          // HLS URLs ride along only as hover/focus prefetch hints for the
          // service worker; nothing here fetches media on its own.
          const thumbSrc = `/api/storyboard/${encodeURIComponent(file.name)}/sheet.jpg?i=0`;
          const prefetchAttrs = `data-prefetch="${esc(file.streamUrl || file.url)}"${file.hlsUrl ? ` data-prefetch-hls="${esc(file.hlsUrl)}"` : ''}`;
          stageMarkup = `<div class="album-item-stage is-video">${selectControl}<span class="album-item-badge" data-duration-badge>${esc(knownDur ? formatDuration(knownDur) : ext)}</span><a class="album-item-video-link" href="${esc(watchHref)}" ${prefetchAttrs} aria-label="Play ${esc(file.originalName)}"><span class="album-item-thumb" data-video-thumb="${esc(file.name || '')}" ></span><span class="album-item-play" aria-hidden="true">${icon('play', true)}</span></a></div>`;
        } else if (kind === 'image') {
          stageMarkup = `<div class="album-item-stage is-image">${selectControl}${badgeMarkup}<button class="album-item-preview" type="button" data-preview-file="${esc(file.name)}" aria-label="Preview ${esc(file.originalName)}"><img class="album-item-img" src="${esc(file.url)}" alt="${esc(file.originalName)}" loading="lazy" decoding="async"><span class="album-item-expand" aria-hidden="true">${icon('expand', true)}</span></button></div>`;
        } else {
          stageMarkup = `<div class="album-item-stage is-file">${selectControl}${badgeMarkup}<a class="album-item-file-placeholder" href="${esc(file.url)}" target="_blank" rel="noopener" aria-label="Open ${esc(file.originalName)}">${icon('file')}<span>${esc(ext)}</span></a></div>`;
        }

        const titleEl = kind === 'image'
          ? `<button class="album-item-title" type="button" data-preview-file="${esc(file.name)}" title="${esc(file.originalName)}">${esc(file.originalName)}</button>`
          : kind === 'video'
            ? `<a class="album-item-title" href="${esc(watchHref)}" title="${esc(file.originalName)}">${esc(file.originalName)}</a>`
            : `<a class="album-item-title" href="${esc(file.url)}" target="_blank" rel="noopener" title="${esc(file.originalName)}">${esc(file.originalName)}</a>`;
        const openHref = kind === 'video' ? watchHref : file.url;

        return `<article class="album-file album-item" data-album-file="${esc(file.name)}" data-kind="${esc(kind)}">${stageMarkup}<div class="album-item-footer"><div class="album-item-info">${titleEl}<span class="album-item-meta" data-meta>${esc(metaParts.join(' · '))}</span>${processingChip(file)}</div><div class="album-item-actions"><button class="album-item-btn" type="button" data-copy-file="${esc(file.url)}" aria-label="Copy link for ${esc(file.originalName)}" title="Copy link">${icon('copy', true)}</button><a class="album-item-btn" href="${esc(openHref)}" target="_blank" rel="noopener" aria-label="Open ${esc(file.originalName)} in new tab" title="${kind === 'video' ? 'Open player' : 'Open original'}">${icon('external', true)}</a>${deleteControl}</div></div></article>`;
      };

      const renderEmptyState = (filtered = false) => {
        if (filtered) {
          return `<div class="album-empty" role="status">${icon('search')}<h3>No matching items</h3><p>Try a different search term or switch the media filter.</p><button class="button button-quiet button-small" type="button" id="album-reset-filters">Clear filters</button></div>`;
        }
        return `<div class="album-empty">${icon('album')}<h3>This album is empty</h3><p>${owned ? 'Files you removed or deleted are no longer shown here. Upload new files or create a fresh album anytime.' : 'There are no files in this album right now.'}</p>${owned ? '<a class="button button-primary button-small" href="/user/albums.php">Back to albums</a>' : '<a class="button button-quiet button-small" href="/">Go to Mew Pocket</a>'}</div>`;
      };

      const selectionDockMarkup = owned
        ? `<div class="album-selection-dock" id="album-selection-dock" role="region" aria-label="Selected album items" hidden>
            <div class="album-dock-inner">
              <span class="album-dock-count" id="album-dock-count" role="status" aria-live="polite">0 selected</span>
              <button class="album-dock-btn" id="album-dock-select-all" type="button">Select all</button>
              <button class="album-dock-btn" id="album-file-bulk-remove" type="button" disabled>Remove from album</button>
              <button class="album-dock-btn is-danger" id="album-file-bulk-delete" type="button" disabled>${icon('trash', true)}<span>Delete selected</span></button>
              <button class="album-dock-btn album-dock-done" id="album-file-bulk-clear" type="button">Done</button>
            </div>
          </div>`
        : '';

      const lightboxMarkup = `<dialog class="album-lightbox" id="album-lightbox" aria-label="Media preview">
        <div class="album-lb-bar">
          <div class="album-lb-meta">
            <strong id="album-lb-title"></strong>
            <span id="album-lb-sub"></span>
          </div>
          <div class="album-lb-actions">
            <button class="album-item-btn" type="button" id="album-lb-copy" aria-label="Copy link" title="Copy link">${icon('copy', true)}</button>
            <a class="album-item-btn" id="album-lb-open" href="#" target="_blank" rel="noopener" aria-label="Open original" title="Open original">${icon('external', true)}</a>
            ${owned ? `<button class="album-item-btn album-item-delete" type="button" id="album-lb-delete" aria-label="Delete file" title="Delete permanently">${icon('trash', true)}</button>` : ''}
            <button class="album-item-btn" type="button" id="album-lb-close" aria-label="Close preview" title="Close (Esc)">${icon('x', true)}</button>
          </div>
        </div>
        <div class="album-lb-stage">
          <button class="album-lb-nav is-prev" type="button" id="album-lb-prev" aria-label="Previous item">${icon('chevronLeft')}</button>
          <div class="album-lb-media" id="album-lb-media"></div>
          <button class="album-lb-nav is-next" type="button" id="album-lb-next" aria-label="Next item">${icon('chevronRight')}</button>
        </div>
      </dialog>`;

      app.innerHTML = `<div class="album-shell">${header()}<main id="main" class="wrap album-page" data-album="${esc(short)}">
        <section class="album-hero">
          <div class="album-hero-top">
            <a class="album-back" href="${esc(backHref)}">${icon('arrowLeft', true)}<span>${esc(backLabel)}</span></a>
            <div class="album-hero-actions">
              ${owned ? `<input type="file" id="album-inline-upload" multiple hidden><button class="button button-primary button-small" type="button" id="album-upload-btn">${icon('upload', true)}<span>Upload files</span></button>` : ''}
              ${owned ? `<button class="button button-quiet button-small" type="button" id="rename-album"><span>Rename</span></button>` : ''}
              <button class="button button-primary button-small" type="button" id="album-copy-link">${icon('link', true)}<span>Copy link</span></button>
              ${owned ? `<button class="button button-quiet button-small album-delete-btn" type="button" id="delete-album">${icon('trash', true)}<span>Delete album</span></button>` : ''}
            </div>
          </div>
          <div class="album-hero-body">
            <h1>${esc(data.album.title)}</h1>
            ${data.album.description ? `<p class="album-description">${esc(data.album.description)}</p>` : ''}
            <p class="album-stats" id="album-summary">${esc(metaSummaryText())}</p>
          </div>
        </section>
        <section class="album-toolbar" id="album-toolbar" aria-label="Filter and manage album items"${data.files.length ? '' : ' hidden'}>
          <div class="album-filters" id="album-filters" role="group" aria-label="Filter by media type"></div>
          <div class="album-toolbar-right">
            <label class="album-search">
              ${icon('search', true)}
              <input id="album-search-input" type="search" placeholder="Filter items…" aria-label="Filter items by filename" autocomplete="off">
            </label>
            <div class="album-sort-wrap">
              <select class="album-sort" id="album-sort-select" aria-label="Sort items">
                <option value="order">Album order</option>
                <option value="name">Name (A–Z)</option>
                <option value="size-desc">Largest first</option>
                <option value="size-asc">Smallest first</option>
              </select>
              ${icon('chevronDown', true)}
            </div>
            ${owned ? `<button class="button button-quiet button-small album-select-toggle" type="button" id="album-select-toggle" aria-pressed="false">Select</button>` : ''}
          </div>
        </section>
        <section class="album-grid-view" id="album-view" aria-live="polite"></section>
        ${selectionDockMarkup}
        ${lightboxMarkup}
      </main>${footer()}</div>`;

      syncRenderedTheme();

      const pageRoot = $('.album-page');
      if (pageRoot) pageRoot.id = 'album-page';
      const renameBtn = $('#rename-album');
      if (renameBtn && owned) {
        renameBtn.onclick = async () => {
          const current = String(data.album.title || '').trim();
          const nextTitle = window.prompt('Rename album', current);
          if (nextTitle === null) return;
          const clean = String(nextTitle).trim().slice(0, 200);
          if (!clean) { toast('An album needs a title.', 'bad'); return; }
          if (clean === current) return;
          renameBtn.disabled = true;
          try {
            const body = new FormData();
            body.append('reqtype', 'editalbum');
            body.append('userhash', getCookie('userhash'));
            body.append('short', short);
            body.append('title', clean);
            body.append('desc', String(data.album.description || ''));
            body.append('files', (data.files || []).map(f => f.name).filter(Boolean).join(' '));
            const res = await fetch('/user/api.php', { method: 'POST', credentials: 'same-origin', body });
            if (!res.ok) throw new Error((await res.text().catch(() => '')) || 'Could not rename album.');
            data.album.title = clean;
            const heading = $('.album-hero-body h1');
            if (heading) heading.textContent = clean;
            document.title = `${clean} · Mew Pocket`;
            toast('Album renamed.', 'good');
          } catch (err) {
            toast(err.message || 'Could not rename album.', 'bad');
          } finally {
            renameBtn.disabled = false;
          }
        };
      }

      const inlineUploadBtn = $('#album-upload-btn');
      const inlineUploadInput = $('#album-inline-upload');
      if (inlineUploadBtn && inlineUploadInput) {
        inlineUploadBtn.onclick = () => inlineUploadInput.click();
        inlineUploadInput.onchange = async () => {
          const files = Array.from(inlineUploadInput.files || []);
          if (!files.length) return;
          inlineUploadBtn.disabled = true;
          const labelSpan = inlineUploadBtn.querySelector('span');
          const origLabel = labelSpan ? labelSpan.textContent : 'Upload files';
          try {
            const names = await uploadFilesForAlbum(files, msg => { if (labelSpan) labelSpan.textContent = msg; });
            if (!names.length) throw new Error('No files were uploaded.');
            if (labelSpan) labelSpan.textContent = 'Adding to album…';
            const body = new FormData();
            body.append('reqtype', 'addtoalbum');
            body.append('userhash', getCookie('userhash'));
            body.append('short', short);
            body.append('files', names.join(' '));
            const res = await fetch('/user/api.php', { method: 'POST', body });
            const msg = (await res.text()).trim();
            if (!res.ok) throw new Error(friendlyServerMessage(msg, res) || 'Could not add files to album.');
            toast(msg || `Added ${names.length} file(s) to album.`);
            location.reload();
          } catch (err) {
            toast(messageForError(err, 'Upload to album failed. Try again.'), 'error');
          } finally {
            inlineUploadInput.value = '';
            inlineUploadBtn.disabled = false;
            if (labelSpan) labelSpan.textContent = origLabel;
          }
        };
      }
      const albumView = $('#album-view');
      const albumSummary = $('#album-summary');
      const toolbar = $('#album-toolbar');
      const filtersWrap = $('#album-filters');
      const searchInput = $('#album-search-input');
      const sortSelect = $('#album-sort-select');
      const selectToggle = $('#album-select-toggle');
      const lightbox = $('#album-lightbox');

      const updateSummaryAndFilters = () => {
        if (albumSummary) albumSummary.textContent = metaSummaryText();
        if (toolbar) toolbar.hidden = data.files.length === 0;
        if (!filtersWrap) return;
        const c = countByKind();
        const typeDefs = [
          { id: 'all', label: 'All', count: c.all },
          { id: 'video', label: 'Videos', count: c.video },
          { id: 'image', label: 'Images', count: c.image },
          { id: 'file', label: 'Files', count: c.file },
        ].filter(item => item.id === 'all' || item.count > 0);
        // Only show filter pills when there is more than one media type.
        if (typeDefs.length <= 2) {
          filtersWrap.innerHTML = '';
          filtersWrap.hidden = true;
          if (activeType !== 'all') activeType = 'all';
          return;
        }
        filtersWrap.hidden = false;
        if (!typeDefs.some(t => t.id === activeType)) activeType = 'all';
        filtersWrap.innerHTML = typeDefs.map(item =>
          `<button class="album-filter-pill${activeType === item.id ? ' is-active' : ''}" type="button" data-filter-type="${item.id}" aria-pressed="${activeType === item.id}">${esc(item.label)} <span class="pill-count">${item.count}</span></button>`
        ).join('');
      };

      const wireDurationBadges = root => {
        (root || document).querySelectorAll('.album-item video').forEach(video => {
          const card = video.closest('.album-item');
          const name = card?.dataset.albumFile;
          const badge = card?.querySelector('[data-duration-badge]');
          const metaEl = card?.querySelector('[data-meta]');
          const show = () => {
            if (!Number.isFinite(video.duration) || video.duration <= 0) return;
            if (name) durations.set(name, video.duration);
            const durText = formatDuration(video.duration);
            if (badge) badge.textContent = durText;
            const fileObj = data.files.find(f => f.name === name);
            if (metaEl && fileObj) {
              const parts = [fileExtBadge(fileObj), Number(fileObj.size) > 0 ? formatAlbumSize(fileObj.size) : '', durText].filter(Boolean);
              metaEl.textContent = parts.join(' · ');
            }
          };
          if (video.readyState >= 1) show();
          else video.addEventListener('loadedmetadata', show, { once: true });
        });
      };

      const destroyCardMedia = card => {
        const video = card.querySelector('video');
        if (!video) return;
        try { if (video.plyr && typeof video.plyr.destroy === 'function') video.plyr.destroy(); } catch { /* ignore */ }
        try { if (video._mwpHls && typeof video._mwpHls.destroy === 'function') video._mwpHls.destroy(); } catch { /* ignore */ }
        try { video.pause(); } catch { /* ignore */ }
      };

      // Album video cards use the storyboard sheet as a pure CSS thumbnail.
      // Storyboard generation is asynchronous: the API answers 202 while the
      // sheet is still rendering, so poll a few times (about 14s total) and
      // leave the neutral placeholder in place if it never materialises. Only
      // cards near the viewport are polled, and nothing here blocks or plays
      // media.
      const STORYBOARD_RETRY_MS = [900, 1800, 3000, 4500, 6000, 8000, 10000, 12000, 15000];
      // Storyboard metadata shipped with the album response, keyed by file
      // name. Cards read from this map first; only cards without a stored
      // sheet fall back to the per-card polling endpoint.
      const storyboardMetaByFile = new Map();

      const applyPosterFallback = node => {
        const name = node && node.dataset && node.dataset.videoThumb;
        if (!name || !node.isConnected) return false;
        const posterUrl = `/api/poster/${encodeURIComponent(name)}.jpg?single=1`;
        const img = new Image();
        img.onload = () => {
          if (!node.isConnected) return;
          node.style.backgroundImage = `url("${posterUrl}")`;
          node.style.backgroundSize = 'cover';
          node.style.backgroundPosition = 'center';
          node.dataset.thumbState = 'done';
        };
        img.onerror = () => {
          if (node.isConnected) node.dataset.thumbState = 'failed';
        };
        img.src = posterUrl;
        return true;
      };

      const applyStoryboardMeta = (node, meta, onFail) => {
        const sheet = meta && meta.ready !== false
          ? (meta.sheet || `/api/storyboard/${encodeURIComponent(node.dataset.videoThumb)}/sheet.jpg?i=0${meta && meta.version ? `&v=${encodeURIComponent(meta.version)}` : ''}`)
          : '';
        if (!sheet) return false;
        const cols = Math.max(1, Number(meta.cols) || 5);
        const rows = Math.max(1, Number(meta.rows) || 5);
        const tile = Number(meta.count) > 1 ? 1 : 0;
        const col = tile % cols;
        const row = Math.floor(tile / cols);
        const x = cols > 1 ? (col / (cols - 1)) * 100 : 0;
        const y = rows > 1 ? (row / (rows - 1)) * 100 : 0;
        const safeSheet = String(sheet).replace(/["\\]/g, '\\$&');
        const img = new Image();
        img.onload = () => {
          if (!node.isConnected) return;
          node.style.backgroundImage = `url("${safeSheet}")`;
          node.style.backgroundSize = `${cols * 100}% ${rows * 100}%`;
          node.style.backgroundPosition = `${x}% ${y}%`;
          node.dataset.thumbState = 'done';
        };
        img.onerror = () => {
          if (!node.isConnected) return;
          if (typeof onFail === 'function') onFail();
          else applyPosterFallback(node);
        };
        img.src = sheet;
        return true;
      };

      const hydrateVideoThumb = node => {
        const name = node.dataset.videoThumb;
        if (!name || node.dataset.thumbState === 'working' || node.dataset.thumbState === 'done') return;
        node.dataset.thumbState = 'working';
        let attempt = 0;
        const attemptFetch = async () => {
          if (!node.isConnected) return;
          try {
            const res = await fetch(`/api/storyboard/${encodeURIComponent(name)}`, { cache: 'no-cache' });
            if (res.ok) {
              const meta = await res.json();
              if (meta && (meta.status === 'unavailable' || meta.status === 'missing')) {
                node.dataset.thumbState = 'failed';
                return;
              }
              if (applyStoryboardMeta(node, meta, () => applyPosterFallback(node))) return;
            } else if (res.status !== 202 && res.status < 500) {
              node.dataset.thumbState = 'failed';
              return;
            }
          } catch { /* network hiccup: fall through to retry */ }
          const delay = STORYBOARD_RETRY_MS[attempt++];
          if (delay == null) {
            applyPosterFallback(node);
            return;
          }
          setTimeout(attemptFetch, delay);
        };
        const cached = storyboardMetaByFile.get(name);
        if (cached && applyStoryboardMeta(node, cached, () => attemptFetch())) return;
        attemptFetch();
      };

      const hydrateVideoThumbs = root => {
        const nodes = root.querySelectorAll('[data-video-thumb]');
        if (!nodes.length) return;
        if (!('IntersectionObserver' in window)) {
          nodes.forEach(hydrateVideoThumb);
          return;
        }
        const observer = new IntersectionObserver(entries => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            observer.unobserve(entry.target);
            hydrateVideoThumb(entry.target);
          }
        }, { rootMargin: '200px 0px' });
        nodes.forEach(node => observer.observe(node));
      };

      const renderGallery = () => {
        // Remember checked items across sort/filter re-renders.
        const checkedSet = new Set($$('#album-view [data-select-album-file]:checked').map(el => el.value));
        albumView.querySelectorAll('.album-item').forEach(destroyCardMedia);
        const list = filteredFiles();
        if (!data.files.length) {
          albumView.innerHTML = renderEmptyState(false);
        } else if (!list.length) {
          albumView.innerHTML = renderEmptyState(true);
        } else {
          const totalItems = list.length;
          const totalPages = Math.max(1, Math.ceil(totalItems / albumPerPage));
          if (albumPage > totalPages) albumPage = totalPages;
          if (albumPage < 1) albumPage = 1;
          syncAlbumUrl();
          const startIdx = (albumPage - 1) * albumPerPage;
          const shown = list.slice(startIdx, startIdx + albumPerPage);
          albumView.innerHTML = shown.map(renderAlbumFileCard).join('');

          const from = startIdx + 1;
          const to = startIdx + shown.length;
          const filteringAlbum = Boolean(activeQuery) || activeType !== 'all';
          const nums = totalPages > 1 ? buildPageNumbers(albumPage, totalPages) : [1];
          const pageButtons = nums.map(item => {
            if (item === '…') return '<span class="fp-ellipsis" aria-hidden="true">…</span>';
            const active = item === albumPage;
            return `<button type="button" class="fp-btn fp-page${active ? ' is-active' : ''}" data-album-page="${item}"${active ? ' aria-current="page"' : ''} aria-label="Page ${item}">${item}</button>`;
          }).join('');
          const perOptions = ALBUM_PAGE_SIZES.map(sz => `<option value="${sz}"${sz === albumPerPage ? ' selected' : ''}>${sz} / page</option>`).join('');
          const pager = document.createElement('nav');
          pager.className = 'file-pagination album-pagination';
          pager.setAttribute('aria-label', 'Album pagination');
          pager.innerHTML = `
            <div class="fp-summary">Showing <strong>${from.toLocaleString()}–${to.toLocaleString()}</strong> of <strong>${totalItems.toLocaleString()}</strong>${filteringAlbum ? ' matching' : ''} item${totalItems === 1 ? '' : 's'}</div>
            ${totalPages > 1 ? `
            <div class="fp-controls" role="group" aria-label="Page navigation">
              <button type="button" class="fp-btn fp-nav" data-album-page="1"${albumPage <= 1 ? ' disabled' : ''} aria-label="First page" title="First page">«</button>
              <button type="button" class="fp-btn fp-nav" data-album-page="${albumPage - 1}"${albumPage <= 1 ? ' disabled' : ''} aria-label="Previous page" title="Previous page">‹ Prev</button>
              <div class="fp-pages">${pageButtons}</div>
              <button type="button" class="fp-btn fp-nav" data-album-page="${albumPage + 1}"${albumPage >= totalPages ? ' disabled' : ''} aria-label="Next page" title="Next page">Next ›</button>
              <button type="button" class="fp-btn fp-nav" data-album-page="${totalPages}"${albumPage >= totalPages ? ' disabled' : ''} aria-label="Last page" title="Last page">»</button>
            </div>` : ''}
            <label class="fp-size">
              <span class="sr-only">Items per page</span>
              <select class="album-per-page" aria-label="Items per page">${perOptions}</select>
            </label>
          `;
          pager.addEventListener('click', event => {
            const btn = event.target.closest('[data-album-page]');
            if (!btn || btn.disabled) return;
            const next = Number(btn.dataset.albumPage);
            if (!Number.isFinite(next) || next === albumPage) return;
            albumPage = next;
            checkedSet.clear();
            renderGallery();
            albumView.scrollIntoView({ behavior: 'smooth', block: 'start' });
          });
          pager.addEventListener('change', event => {
            if (!event.target.matches('.album-per-page')) return;
            const nextPer = Number(event.target.value);
            if (!ALBUM_PAGE_SIZES.includes(nextPer)) return;
            albumPerPage = nextPer;
            try { localStorage.setItem('mwp_album_per_page', String(nextPer)); } catch { /* ignore */ }
            albumPage = 1;
            checkedSet.clear();
            renderGallery();
            albumView.scrollIntoView({ behavior: 'smooth', block: 'start' });
          });
          albumView.appendChild(pager);
          if (checkedSet.size) {
            $$('#album-view [data-select-album-file]').forEach(box => {
              if (checkedSet.has(box.value)) box.checked = true;
            });
          }
          // Keep storyboard metadata from the album response available to the
          // card hydrator.
          for (const file of shown) {
            if (file && file.name && file.storyboard) storyboardMetaByFile.set(file.name, file.storyboard);
          }
          hydrateVideoThumbs(albumView);
        }
        albumFileSelectAnchor = null;
        if (owned) syncAlbumFileBulkBar();
      };

      const removeCardsFromView = names => {
        const removedSet = new Set(names);
        data.files = data.files.filter(file => !removedSet.has(file.name));
        for (const name of removedSet) {
          const card = Array.from(albumView.querySelectorAll('[data-album-file]')).find(el => el.dataset.albumFile === name);
          if (!card) continue;
          destroyCardMedia(card);
          card.remove();
        }
        updateSummaryAndFilters();
        if (!data.files.length) {
          albumView.innerHTML = renderEmptyState(false);
          pageRoot?.classList.remove('is-selecting');
        } else if (!albumView.querySelector('.album-item')) {
          albumView.innerHTML = renderEmptyState(true);
        }
        albumFileSelectAnchor = null;
        if (owned) syncAlbumFileBulkBar();
      };

      const refreshAlbumContents = async () => {
        const freshRes = await fetch(`/api/albums/${encodeURIComponent(short)}`, { cache: 'no-store' });
        if (!freshRes.ok) return;
        const fresh = await freshRes.json();
        data.files = Array.isArray(fresh.files) ? fresh.files : [];
        resetGalleryPaging();
        updateSummaryAndFilters();
        renderGallery();
      };

      const getPreviewableList = () => filteredFiles().filter(f => mediaKind(f) === 'image');

      const showLightboxItem = name => {
        if (!lightbox) return;
        const list = getPreviewableList();
        const idx = list.findIndex(f => f.name === name);
        if (idx < 0) return;
        const file = list[idx];
        lightboxName = file.name;
        const titleEl = $('#album-lb-title');
        const subEl = $('#album-lb-sub');
        const openEl = $('#album-lb-open');
        const mediaEl = $('#album-lb-media');
        const prevBtn = $('#album-lb-prev');
        const nextBtn = $('#album-lb-next');
        if (titleEl) titleEl.textContent = file.originalName || file.name;
        const metaParts = [fileExtBadge(file), Number(file.size) > 0 ? formatAlbumSize(file.size) : '', `${idx + 1} of ${list.length}`].filter(Boolean);
        if (subEl) subEl.textContent = metaParts.join(' · ');
        if (openEl) openEl.href = file.url;
        if (mediaEl) {
          const isSvg = fileExtBadge(file) === 'SVG' || /\.svg(?:\?|$)/i.test(String(file.url || ''));
          mediaEl.innerHTML = `<img${isSvg ? ' class="is-svg"' : ''} src="${esc(file.url)}" alt="${esc(file.originalName)}">`;
          const previewImg = mediaEl.querySelector('img');
          if (previewImg) {
            previewImg.addEventListener('error', () => {
              mediaEl.innerHTML = `<div class="album-lb-error"><p>Preview unavailable.</p><a class="button button-quiet button-small" href="${esc(file.url)}" target="_blank" rel="noopener">Open original</a></div>`;
            }, { once: true });
          }
        }
        const showNav = list.length > 1;
        if (prevBtn) prevBtn.hidden = !showNav;
        if (nextBtn) nextBtn.hidden = !showNav;
        if (!lightbox.open) lightbox.showModal();
      };

      const stepLightbox = delta => {
        if (!lightbox || !lightbox.open || !lightboxName) return;
        const list = getPreviewableList();
        if (list.length <= 1) return;
        const idx = list.findIndex(f => f.name === lightboxName);
        if (idx < 0) return;
        const next = list[(idx + delta + list.length) % list.length];
        showLightboxItem(next.name);
      };

      const closeLightbox = () => {
        if (!lightbox || !lightbox.open) return;
        lightbox.close();
      };

      if (lightbox) {
        lightbox.addEventListener('close', () => {
          const mediaEl = $('#album-lb-media');
          if (mediaEl) mediaEl.innerHTML = '';
          lightboxName = null;
          if (lightboxOpener && lightboxOpener.isConnected) lightboxOpener.focus();
          lightboxOpener = null;
        });
        lightbox.addEventListener('click', event => {
          if (event.target === lightbox) closeLightbox();
        });
        $('#album-lb-close')?.addEventListener('click', closeLightbox);
        $('#album-lb-prev')?.addEventListener('click', () => stepLightbox(-1));
        $('#album-lb-next')?.addEventListener('click', () => stepLightbox(1));
        $('#album-lb-copy')?.addEventListener('click', async () => {
          const file = data.files.find(f => f.name === lightboxName);
          if (file) await copyText(file.url);
        });
        $('#album-lb-delete')?.addEventListener('click', async () => {
          const name = lightboxName;
          if (!name) return;
          const file = data.files.find(f => f.name === name);
          const list = getPreviewableList();
          const idx = list.findIndex(f => f.name === name);
          const label = file?.originalName || name;
          if (!window.confirm(`Delete “${label}” permanently? Its link will stop working everywhere. This cannot be undone.`)) return;
          const btn = $('#album-lb-delete');
          if (btn) btn.disabled = true;
          try {
            const message = await requestDeleteFiles([name]);
            if (parseRemovedCount(message) === 0) {
              toast('Could not delete this file — you may not own it. Use “Remove from album” to unlink it instead.', 'error');
              return;
            }
            const nextFile = list.length > 1 ? list[(idx + 1) % list.length] : null;
            removeCardsFromView([name]);
            toast('File deleted. Its link no longer works.');
            if (nextFile && nextFile.name !== name) showLightboxItem(nextFile.name);
            else closeLightbox();
          } catch (error) {
            toast(messageForError(error, 'The file could not be deleted. Try again.'), 'error');
          } finally {
            if (btn) btn.disabled = false;
          }
        });
        lightbox.addEventListener('keydown', event => {
          if (event.key === 'ArrowLeft') { event.preventDefault(); stepLightbox(-1); }
          else if (event.key === 'ArrowRight') { event.preventDefault(); stepLightbox(1); }
        });
      }

      // Copy album link button in hero.
      const copyAlbumBtn = $('#album-copy-link');
      if (copyAlbumBtn) {
        let copyTimer;
        copyAlbumBtn.addEventListener('click', async () => {
          const ok = await copyText(albumShareUrl);
          if (!ok) return;
          const span = copyAlbumBtn.querySelector('span');
          if (span) span.textContent = 'Copied!';
          clearTimeout(copyTimer);
          copyTimer = setTimeout(() => { if (span && span.isConnected) span.textContent = 'Copy link'; }, 1600);
        });
      }

      // Filter pills, search, sort.
      if (filtersWrap) {
        filtersWrap.addEventListener('click', event => {
          const pill = event.target.closest('[data-filter-type]');
          if (!pill) return;
          const next = pill.dataset.filterType;
          if (next === activeType) return;
          activeType = next;
          resetGalleryPaging();
          updateSummaryAndFilters();
          renderGallery();
        });
      }
      if (searchInput) {
        let searchTimer;
        searchInput.addEventListener('input', () => {
          clearTimeout(searchTimer);
          searchTimer = setTimeout(() => {
            activeQuery = searchInput.value;
            resetGalleryPaging();
            renderGallery();
          }, 120);
        });
      }
      if (sortSelect) {
        sortSelect.addEventListener('change', () => {
          activeSort = sortSelect.value;
          resetGalleryPaging();
          renderGallery();
        });
      }

      // Delete whole album.
      const deleteAlbumButton = $('#delete-album');
      if (deleteAlbumButton) {
        deleteAlbumButton.addEventListener('click', async () => {
          if (!window.confirm(`Delete album “${data.album.title}”? Its link will stop working for everyone. The videos and files in this album will also be deleted permanently.`)) return;
          deleteAlbumButton.disabled = true;
          try {
            const message = await requestDeleteAlbum(short);
            toast(message || 'Album deleted. Its link no longer works.');
            location.assign('/user/albums.php');
          } catch (error) {
            toast(messageForError(error, 'The album could not be deleted. Try again.'), 'error');
            if (deleteAlbumButton.isConnected) deleteAlbumButton.disabled = false;
          }
        });
      }

      // Delegated clicks inside the gallery grid (preview, copy, reset filters, select, single delete).
      albumView.addEventListener('change', event => {
        if (owned && event.target.matches('[data-select-album-file]')) {
          if (event.target.checked) pageRoot?.classList.add('is-selecting');
          syncAlbumFileBulkBar();
        }
      });
      albumView.addEventListener('click', async event => {
        // Video cards are plain links to the dedicated watch page. Return
        // before any preview/player handling can swallow that navigation.
        if (event.target.closest('.album-item-video-link')) return;
        if (event.target.closest('#album-reset-filters')) {
          activeType = 'all';
          activeQuery = '';
          if (searchInput) searchInput.value = '';
          resetGalleryPaging();
          updateSummaryAndFilters();
          renderGallery();
          return;
        }
        const previewTrigger = event.target.closest('[data-preview-file]');
        if (previewTrigger) {
          lightboxOpener = previewTrigger;
          showLightboxItem(previewTrigger.dataset.previewFile);
          return;
        }
        const copyBtn = event.target.closest('[data-copy-file]');
        if (copyBtn) {
          await copyText(copyBtn.dataset.copyFile);
          return;
        }
        if (!owned) return;
        handleSelectClick(event, {
          itemSelector: '[data-select-album-file]',
          rowSelector: '.album-item',
          labelSelector: '.album-item-select',
          getAnchor: () => albumFileSelectAnchor,
          setAnchor: input => { albumFileSelectAnchor = input; },
          sync: syncAlbumFileBulkBar,
        });
        const deleteButton = event.target.closest('[data-delete-album-file]');
        if (!deleteButton) return;
        const name = deleteButton.dataset.deleteAlbumFile;
        const file = data.files.find(item => item.name === name);
        const label = file?.originalName || name || 'this file';
        if (!window.confirm(`Delete “${label}” permanently? Its link will stop working everywhere. This cannot be undone.`)) return;
        deleteButton.disabled = true;
        try {
          const message = await requestDeleteFiles([name]);
          if (parseRemovedCount(message) === 0) {
            toast('Could not delete this file — you may not own it. Use “Remove from album” to unlink it instead.', 'error');
            return;
          }
          removeCardsFromView([name]);
          toast('File deleted. Its link no longer works.');
        } catch (error) {
          toast(messageForError(error, 'The file could not be deleted. Try again.'), 'error');
        } finally {
          if (deleteButton.isConnected) deleteButton.disabled = false;
        }
      });

      // Owner selection mode toggle and floating dock controls.
      if (owned) {
        const clearAllSelection = () => {
          albumFileSelectAnchor = null;
          pageRoot?.classList.remove('is-selecting');
          $$('#album-view [data-select-album-file]').forEach(input => {
            input.checked = false;
            if (document.activeElement === input) input.blur();
          });
          syncAlbumFileBulkBar();
        };
        if (selectToggle) {
          selectToggle.addEventListener('click', () => {
            const active = pageRoot?.classList.contains('is-selecting') || $$('#album-view [data-select-album-file]:checked').length > 0;
            if (active) clearAllSelection();
            else {
              pageRoot?.classList.add('is-selecting');
              syncAlbumFileBulkBar();
            }
          });
        }
        const dockSelectAll = $('#album-dock-select-all');
        if (dockSelectAll) {
          dockSelectAll.addEventListener('click', () => {
            const visible = $$('#album-view [data-select-album-file]').filter(box => {
              const card = box.closest('.album-item');
              return !card || !card.hidden;
            });
            const allSelected = visible.length > 0 && visible.every(box => box.checked);
            visible.forEach(box => { box.checked = !allSelected; });
            albumFileSelectAnchor = null;
            syncAlbumFileBulkBar();
          });
        }
        $('#album-file-bulk-clear')?.addEventListener('click', () => {
          clearAllSelection();
          selectToggle?.focus();
        });
        const bulkRemove = $('#album-file-bulk-remove');
        if (bulkRemove) bulkRemove.addEventListener('click', async () => {
          const names = syncAlbumFileBulkBar();
          if (!names.length) return;
          const label = names.length === 1 ? '1 selected item' : `${names.length} selected items`;
          if (!window.confirm(`Remove ${label} from this album? ${names.length === 1 ? 'The file' : 'The files'} will stay in My files.`)) return;
          bulkRemove.disabled = true;
          bulkRemove.textContent = 'Removing…';
          try {
            await requestRemoveFromAlbum(short, names);
            removeCardsFromView(names);
            toast(`Removed ${names.length} item${names.length === 1 ? '' : 's'} from this album.`);
          } catch (error) {
            toast(messageForError(error, 'Could not remove the selected items from this album. Try again.'), 'error');
          } finally {
            if (bulkRemove.isConnected) { bulkRemove.textContent = 'Remove from album'; syncAlbumFileBulkBar(); }
          }
        });
        const bulkDelete = $('#album-file-bulk-delete');
        if (bulkDelete) bulkDelete.addEventListener('click', async () => {
          const names = syncAlbumFileBulkBar();
          if (!names.length) return;
          const label = names.length === 1 ? '1 selected file' : `${names.length} selected files`;
          if (!window.confirm(`Delete ${label} permanently? ${names.length === 1 ? 'Its link' : 'Their links'} will stop working everywhere. This cannot be undone.`)) return;
          bulkDelete.disabled = true;
          const span = bulkDelete.querySelector('span');
          if (span) span.textContent = 'Deleting…';
          try {
            const message = await requestDeleteFiles(names);
            const removed = parseRemovedCount(message);
            if (removed === 0) {
              toast('Could not delete the selected files — you may not own them. Use “Remove from album” to unlink them instead.', 'error');
              return;
            }
            if (removed !== null && removed < names.length) {
              await refreshAlbumContents();
              toast(`Deleted ${removed} of ${names.length} selected files. Remaining items may belong to another account or failed to delete.`, 'error');
            } else {
              removeCardsFromView(names);
              toast(`Deleted ${names.length} file${names.length === 1 ? '' : 's'}.`);
            }
          } catch (error) {
            toast(messageForError(error, 'The selected files could not be deleted. Try again.'), 'error');
          } finally {
            if (bulkDelete.isConnected) {
              if (span) span.textContent = 'Delete selected';
              syncAlbumFileBulkBar();
            }
          }
        });
        document.addEventListener('keydown', event => {
          if (event.key !== 'Escape') return;
          if (lightbox && lightbox.open) return;
          if (pageRoot?.classList.contains('is-selecting') || $$('#album-view [data-select-album-file]:checked').length > 0) {
            clearAllSelection();
          }
        });
      }

      updateSummaryAndFilters();
      renderGallery();
      startProcessingPoll(data.files);
      // Move focus to the album heading? Only if user navigated client-side; keep clean initial state.
    } catch (error) {
      const msg = messageForError(error, 'This album may have moved, or the link might be mistyped.');
      app.innerHTML = `<div class="album-shell">${header()}<main id="main" class="wrap page-404"><span class="eyebrow">NOT FOUND</span><h1>This album is taking a break.</h1><p class="muted">${esc(msg)}</p><div class="album-error-actions"><button class="button button-quiet" type="button" id="album-retry">Try again</button><a class="button button-primary" href="${esc(backHref)}">${icon('arrowLeft', true)} Back to ${esc(backLabel)}</a></div></main>${footer()}</div>`;
      syncRenderedTheme();
      $('#album-retry')?.addEventListener('click', () => initAlbum());
    }
  }

  function syncRenderedTheme() {
    const dark = document.documentElement.dataset.theme === 'dark';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#221d27' : '#f3edf7');
    $$('[data-theme-toggle]').forEach(toggle => {
      // Keep the accessible name equal to the visible label; aria-pressed
      // communicates the on/off state without a mismatched aria-label.
      toggle.textContent = dark ? 'Light theme' : 'Dark theme';
      toggle.setAttribute('aria-pressed', String(dark));
      toggle.removeAttribute('aria-label');
    });
  }

  function initTheme() {
    const isDark = /(?:^|;\s*)darktheme=1(?:;|$)/.test(document.cookie);
    const applyTheme = dark => {
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
      syncRenderedTheme();
    };
    applyTheme(isDark);
    document.addEventListener('click', event => {
      const toggle = event.target.closest('[data-theme-toggle]');
      if (!toggle) return;
      const dark = document.documentElement.dataset.theme !== 'dark';
      const secure = location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = dark
        ? `darktheme=1; Max-Age=2678400; Path=/; SameSite=Lax${secure}`
        : `darktheme=; Max-Age=0; Path=/; SameSite=Lax${secure}`;
      applyTheme(dark);
    });
  }

  const pageTitles = { home: 'Simple file sharing', litterbox: 'Temporary uploads', faq: 'Frequently asked questions', tools: 'Upload and sharing tools', legal: 'Terms and privacy', contact: 'Contact', login: 'Sign in', register: 'Create an account', forgot: 'Can’t sign in?', library: 'My files', albums: 'Albums', settings: 'Settings', album: 'Shared album', notfound: 'Page not found' };
  // Persistent floating upload tray (lives outside #app so SPA route changes keep it intact).
  let uploadTrayEl = null;
  const activeTrayItems = new Map();
  function renderUploadTray() {
    if (!document.body) return;
    if (!activeTrayItems.size) {
      if (uploadTrayEl) { uploadTrayEl.remove(); uploadTrayEl = null; }
      return;
    }
    if (!uploadTrayEl) {
      uploadTrayEl = document.createElement('div');
      uploadTrayEl.id = 'mwp-upload-tray';
      uploadTrayEl.setAttribute('role', 'status');
      uploadTrayEl.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:9998;width:min(340px,calc(100vw - 32px));background:#141418;color:#f8fafc;border:1px solid rgba(255,255,255,.16);border-radius:12px;padding:12px;box-shadow:0 16px 40px rgba(0,0,0,.55);font:500 12.5px/1.4 system-ui,-apple-system,sans-serif;';
      document.body.appendChild(uploadTrayEl);
    }
    const rows = Array.from(activeTrayItems.values()).map(it => {
      const pct = Math.max(0, Math.min(100, Number(it.pct) || 0));
      return `<div style="margin-top:8px"><div style="display:flex;justify-content:space-between;gap:8px"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(it.name)}</span><span style="flex:none;color:#cbd5e1">${esc(it.label || `${pct}%`)}</span></div><div style="height:4px;border-radius:999px;background:rgba(255,255,255,.14);margin-top:5px;overflow:hidden"><div style="height:100%;width:${pct}%;background:#ffffff;transition:width .15s ease"></div></div></div>`;
    }).join('');
    uploadTrayEl.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;font-weight:700"><span>Uploading ${activeTrayItems.size} file${activeTrayItems.size === 1 ? '' : 's'}…</span><span style="color:#94a3b8;font-weight:500;font-size:11px">safe to browse</span></div>${rows}`;
  }
  function updateTrayItem(id, data) {
    if (data === null) activeTrayItems.delete(id);
    else activeTrayItems.set(id, data);
    renderUploadTray();
  }
  function resolvePageName(pathname) {
    const clean = String(pathname || '/').replace(/\/+$/, '') || '/';
    if (clean === '/') return { page: 'home', isLitterbox: false };
    if (clean === '/litterbox.php') return { page: 'litterbox', isLitterbox: true };
    if (clean === '/faq.php') return { page: 'faq', isLitterbox: false };
    if (clean === '/tools.php') return { page: 'tools', isLitterbox: false };
    if (clean === '/legal.php') return { page: 'legal', isLitterbox: false };
    if (clean === '/contact.php') return { page: 'contact', isLitterbox: false };
    if (clean === '/user/login.php') return { page: 'login', isLitterbox: false };
    if (clean === '/user/register.php') return { page: 'register', isLitterbox: false };
    if (clean === '/user/forgot.php' || clean === '/user/forgotpassword.php' || clean === '/user/reset_password.php') return { page: 'forgot', isLitterbox: false };
    if (clean === '/user/index.php') return { page: 'library', isLitterbox: false };
    if (clean === '/user/albums.php') return { page: 'albums', isLitterbox: false };
    if (clean === '/user/settings.php') return { page: 'settings', isLitterbox: false };
    if (/^\/a\/[^/]+$/.test(clean)) return { page: 'album', isLitterbox: false };
    return { page: 'notfound', isLitterbox: false };
  }
  const descriptions = { home: 'Upload and share files. Small files need no account; larger uploads need one.', litterbox: 'Upload a file and choose when its temporary sharing link expires.', faq: 'Answers about uploads, file links, account libraries, albums, and privacy.', tools: 'Upload files, create temporary links, and organize files into albums.', legal: 'Read how file links, storage, account data, and temporary file expiry work.', contact: 'Contact the site operator or report a file or broken link.' };
  const description = document.querySelector('meta[name="description"]');
  function renderCurrentRoute(targetPage = page, targetLitterbox = isLitterbox) {
    document.title = `${pageTitles[targetPage] || 'File sharing'} · Mew Pocket`;
    if (description && descriptions[targetPage]) description.content = descriptions[targetPage];
    if (targetPage === 'home' || targetPage === 'litterbox') { app.innerHTML = homeMarkup(targetLitterbox); initHomeLayout(); initUpload(); }
    else if (targetPage in pages) { app.innerHTML = renderStaticPage(pages[targetPage]); mountArtworks('page'); if (targetPage === 'contact') initContact(); if (targetPage === 'tools') initToolsPage(); }
    else if (targetPage === 'login' || targetPage === 'register' || targetPage === 'forgot') { app.innerHTML = authMarkup(targetPage); mountArtworks('page'); initAuth(); }
    else if (targetPage === 'library') { app.innerHTML = renderLibrary(); mountArtworks('page'); initLibrary(); }
    else if (targetPage === 'albums') { app.innerHTML = renderAlbums(); mountArtworks('page'); initAlbums(); }
    else if (targetPage === 'settings') { app.innerHTML = renderSettings(); mountArtworks('page'); initSettings(); }
    else if (targetPage === 'album') { initAlbum().then(() => mountArtworks('page')).catch(() => mountArtworks('page')); }
    else { app.innerHTML = `${header()}<main id="main" class="wrap page-404"><span class="eyebrow">404 ? NOT FOUND</span><h1>Nothing here just yet.</h1><p class="muted">The page may have moved. Your files are safe.</p><a class="button button-primary" href="/">Back to the upload page ${icon('arrow', true)}</a></main>${footer()}`; mountArtworks('page'); }
    syncRenderedTheme();
  }
  renderCurrentRoute(page, isLitterbox);

  // Keep active uploads alive when navigating between Mew Pocket pages.
  document.addEventListener('click', event => {
    if (foregroundUploads || activeUploadCount <= 0) return;
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest('a[href]');
    if (!link || link.target === '_blank' || link.hasAttribute('download')) return;
    let url;
    try { url = new URL(link.href, location.origin); } catch { return; }
    if (url.origin !== location.origin) return;
    if (/^\/(files|i|api|internal|ops|admin)\b/.test(url.pathname)) return;
    const next = resolvePageName(url.pathname);
    if (next.page === 'notfound') return;
    event.preventDefault();
    history.pushState(null, '', url.pathname + url.search + url.hash);
    window.scrollTo(0, 0);
    renderCurrentRoute(next.page, next.isLitterbox);
  });
  window.addEventListener('popstate', () => {
    if (foregroundUploads || activeUploadCount <= 0) return;
    const next = resolvePageName(location.pathname);
    renderCurrentRoute(next.page, next.isLitterbox);
  });

  // A view change is a new page: stale scroll position from the previous
  // view made pages land mid-scroll (scroll restoration carried the old
  // offset into every SPA navigation). Honour hash targets, else go to top.
  if (location.hash) {
    const target = document.getElementById(location.hash.slice(1));
    if (target) target.scrollIntoView({ block: 'start' });
    else window.scrollTo(0, 0);
  } else {
    window.scrollTo(0, 0);
  }

  initTheme();
  showResumeHint();

  document.addEventListener('click', event => {
    const trigger = event.target.closest('[data-menu-toggle]');
    if (!trigger) return;
    const nav = document.querySelector('[data-site-nav]');
    const expanded = trigger.getAttribute('aria-expanded') === 'true';
    trigger.setAttribute('aria-expanded', String(!expanded));
    trigger.setAttribute('aria-label', expanded ? 'Open navigation' : 'Close navigation');
    nav?.classList.toggle('is-open', !expanded);
  });

  $('#choose-file')?.addEventListener('click', () => $('#file-input')?.click());

  function $$(selector, root = document) { return [...root.querySelectorAll(selector)]; }
})();
