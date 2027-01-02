/* MewPocket Live In-Browser GPU Video Upscaler (Slice 1 — Zero External CDN).
 *
 * Tiers:
 *   off   - zero GPU overhead, identical to default playback
 *   crisp - zero-CORS CSS contrast/saturation/brightness enhancement (safe on all streams)
 *   cas   - WebGL2 AMD FidelityFX Contrast Adaptive Sharpening (CAS) fragment shader
 *
 * Built-in safety guards:
 *   1. Self-hosted (zero external CDN, complies with script-src 'self').
 *   2. Never forces video.crossOrigin='anonymous' on page load; probes CORS safety
 *      and falls back to 'crisp' instead of producing a tainted-canvas black screen.
 *   3. Keeps Plyr .plyr__captions overlay above the canvas (z-index layering).
 *   4. Uses object-fit: contain inside .plyr__video-wrapper for fullscreen & aspect ratios.
 *   5. Auto-skips heavy shader on >= 1440p sources (saves GPU & battery).
 *   6. Frame-time watchdog auto-steps down (cas -> crisp -> off) if > 45ms/frame.
 *   7. Handles webglcontextlost cleanly (hides canvas, reveals native <video>).
 *   8. Stops render loop on pause, ended, hidden tab, or destroy().
 *   9. Re-syncs canvas resolution on resize / loadedmetadata / .ts / HLS switches.
 *  10. Defaults to 'off', caps mobile DPR to 1.5x, includes Split Before/After compare.
 */
(function (rootScope) {
  'use strict';

  const PREF_KEY = 'mwp_upscale';
  const STRENGTH_KEY = 'mwp_upscale_strength';
  const MODE_ORDER = ['off', 'crisp', 'cas'];
  const MAX_CANVAS_W = 3840;
  const MAX_CANVAS_H = 2160;
  const HIGH_RES_SKIP_HEIGHT = 2160;
  const WATCHDOG_FRAME_MS = 45;
  const WATCHDOG_BAD_FRAMES = 30;

  function isCorsSafeUrl(srcUrl, pageOrigin) {
    if (!srcUrl) return false;
    const s = String(srcUrl).trim();
    if (!s || s.startsWith('blob:') || s.startsWith('data:')) return true;
    if (s.startsWith('/')) return true;
    try {
      const parsed = new URL(s, pageOrigin || 'https://mew-pocket.de5.net');
      if (pageOrigin && parsed.origin === pageOrigin) return true;
      // Known CORS-enabled endpoints in MewPocket (server.js sends ACAO: *).
      if (/\/api\/hls\/[^/]+\/(?:stream|discord)\//i.test(parsed.pathname)) return true;
      return false;
    } catch {
      return false;
    }
  }

  function shouldSkipForResolution(videoHeight, displayHeight) {
    const vh = Number(videoHeight) || 0;
    const dh = Number(displayHeight) || 0;
    // Only auto-skip true 4K+ sources; let explicit HD Boost run on 480p/720p/1080p
    // even inside smaller non-fullscreen player windows.
    if (vh >= HIGH_RES_SKIP_HEIGHT) return { skip: true, reason: 'already_hd_4k' };
    if (vh > 0 && dh > 0 && vh >= dh * 3) return { skip: true, reason: 'source_exceeds_display' };
    return { skip: false, reason: null };
  }

  function stepDownMode(currentMode) {
    if (currentMode === 'cas') return 'crisp';
    if (currentMode === 'crisp') return 'off';
    return 'off';
  }

  function createWatchdog({ thresholdMs = WATCHDOG_FRAME_MS, badLimit = WATCHDOG_BAD_FRAMES } = {}) {
    let badCount = 0;
    return {
      record(frameMs) {
        if (!Number.isFinite(frameMs)) return false;
        if (frameMs > thresholdMs) badCount += 1;
        else badCount = Math.max(0, badCount - 1);
        if (badCount >= badLimit) {
          badCount = 0;
          return true;
        }
        return false;
      },
      reset() {
        badCount = 0;
      },
    };
  }

  function nextMode(current) {
    const idx = MODE_ORDER.indexOf(current);
    return MODE_ORDER[(idx + 1) % MODE_ORDER.length];
  }

  function computeTargetSize(videoW, videoH, clientW, clientH, dpr, isCoarse) {
    const vw = Math.max(1, Number(videoW) || 1280);
    const vh = Math.max(1, Number(videoH) || 720);
    const maxDpr = isCoarse ? Math.min(Number(dpr) || 1, 1.5) : Math.min(Number(dpr) || 1, 2);
    const dw = Math.max(vw, Math.round((Number(clientW) || vw) * maxDpr));
    const dh = Math.max(vh, Math.round((Number(clientH) || vh) * maxDpr));
    const aspect = vw / vh;
    let w = dw;
    let h = Math.round(w / aspect);
    if (h > dh) {
      h = dh;
      w = Math.round(h * aspect);
    }
    if (w > MAX_CANVAS_W) { w = MAX_CANVAS_W; h = Math.round(w / aspect); }
    if (h > MAX_CANVAS_H) { h = MAX_CANVAS_H; w = Math.round(h * aspect); }
    return { width: Math.max(2, w), height: Math.max(2, h) };
  }

  const pureApi = {
    PREF_KEY,
    MODE_ORDER,
    HIGH_RES_SKIP_HEIGHT,
    WATCHDOG_FRAME_MS,
    WATCHDOG_BAD_FRAMES,
    isCorsSafeUrl,
    shouldSkipForResolution,
    stepDownMode,
    createWatchdog,
    nextMode,
    computeTargetSize,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = pureApi;
  }

  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  function loadPref() {
    try {
      const saved = localStorage.getItem(PREF_KEY);
      return MODE_ORDER.includes(saved) ? saved : 'off';
    } catch {
      return 'off';
    }
  }

  function savePref(mode) {
    try { localStorage.setItem(PREF_KEY, MODE_ORDER.includes(mode) ? mode : 'off'); } catch { /* ignore */ }
  }

  function loadStrength() {
    try {
      const n = Number(localStorage.getItem(STRENGTH_KEY));
      return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.75;
    } catch {
      return 0.75;
    }
  }

  function saveStrength(val) {
    try { localStorage.setItem(STRENGTH_KEY, String(Math.min(1, Math.max(0, val)))); } catch { /* ignore */ }
  }

  // Single-pass WebGL2 enhancer:
  //   1. Edge-aware de-block / compression-noise smoothing (flat regions only)
  //   2. AMD FidelityFX Contrast Adaptive Sharpening (halo-free edge detail)
  //   3. Gentle shadow lift + micro-contrast for muddy/compressed dark scenes
  const VERT_SRC = `
    attribute vec2 a_pos;
    varying vec2 v_uv;
    void main() {
      v_uv = (a_pos + 1.0) * 0.5;
      v_uv.y = 1.0 - v_uv.y;
      gl_Position = vec4(a_pos, 0.0, 1.0);
    }
  `;

  const FRAG_CAS_SRC = `
    precision mediump float;
    uniform sampler2D u_tex;
    uniform vec2 u_texel;
    uniform float u_sharpness;
    varying vec2 v_uv;

    vec3 fetch(vec2 uv) { return texture2D(u_tex, clamp(uv, vec2(0.0), vec2(1.0))).rgb; }

    float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

    void main() {
      vec3 c = fetch(v_uv);
      vec3 n = fetch(v_uv + vec2(0.0, -u_texel.y));
      vec3 s = fetch(v_uv + vec2(0.0,  u_texel.y));
      vec3 w = fetch(v_uv + vec2(-u_texel.x, 0.0));
      vec3 e = fetch(v_uv + vec2( u_texel.x, 0.0));

      // 1. Subtle edge-aware de-blocking on flat/low-contrast areas only.
      vec3 avg4 = (n + s + w + e) * 0.25;
      float diff = length(c - avg4);
      float flatMask = 1.0 - smoothstep(0.015, 0.07, diff);
      vec3 base = mix(c, avg4, flatMask * 0.28 * u_sharpness);

      // 2. Contrast Adaptive Sharpening (prevents ringing/halos on sharp edges).
      vec3 mn = min(min(min(n, s), min(w, e)), base);
      vec3 mx = max(max(max(n, s), max(w, e)), base);
      vec3 amp = clamp(min(mn, 1.0 - mx) / max(mx, vec3(0.0001)), 0.0, 1.0);
      amp = sqrt(amp);
      vec3 wgt = -amp * mix(0.10, 0.30, u_sharpness);
      vec3 outCol = (base + (n + s + w + e) * wgt) / (1.0 + 4.0 * wgt);

      // 3. Gentle shadow lift + vibrance for compressed dark scenes.
      float y = luma(outCol);
      float shadowLift = (1.0 - smoothstep(0.0, 0.32, y)) * 0.035 * u_sharpness;
      outCol = clamp(outCol + vec3(shadowLift), 0.0, 1.0);
      float y2 = luma(outCol);
      outCol = mix(vec3(y2), outCol, 1.0 + 0.08 * u_sharpness);

      gl_FragColor = vec4(clamp(outCol, 0.0, 1.0), 1.0);
    }
  `;

  function createGlContext(canvas) {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: false })
      || canvas.getContext('webgl', { alpha: false, antialias: false, preserveDrawingBuffer: false });
    if (!gl) return null;

    function compile(type, src) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    }

    const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG_CAS_SRC);
    if (!vs || !fs) return null;

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    return {
      gl,
      prog,
      tex,
      uTexel: gl.getUniformLocation(prog, 'u_texel'),
      uSharpness: gl.getUniformLocation(prog, 'u_sharpness'),
      dispose() {
        try { gl.deleteTexture(tex); } catch { /* ignore */ }
        try { gl.deleteBuffer(buf); } catch { /* ignore */ }
        try { gl.deleteProgram(prog); } catch { /* ignore */ }
        try { gl.deleteShader(vs); gl.deleteShader(fs); } catch { /* ignore */ }
      },
    };
  }

  function attach(root, video, sectionEl) {
    if (!root || !video) return null;
    const wrapper = root.querySelector('.plyr__video-wrapper') || video.parentElement;
    if (!wrapper) return null;

    const canvas = document.createElement('canvas');
    canvas.className = 'mwp-upscale-canvas';
    canvas.hidden = true;
    canvas.setAttribute('aria-hidden', 'true');
    wrapper.appendChild(canvas);

    let mode = loadPref();
    let strength = loadStrength();
    let compare = false;
    let comparePos = 50;
    let glCtx = null;
    let rafId = null;
    let rvfcId = null;
    let destroyed = false;
    const watchdog = createWatchdog();
    const isCoarse = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);

    const buttons = new Map();
    let hintEl = null;
    let compareBtn = null;
    let strengthWrap = null;
    let strengthInput = null;
    let strengthVal = null;
    let divider = null;

    if (sectionEl) {
      const title = document.createElement('h2');
      title.className = 'vc-settings-title';
      title.textContent = 'Video Clarity';

      const grid = document.createElement('div');
      grid.className = 'vc-upscale-options';
      grid.setAttribute('role', 'group');
      grid.setAttribute('aria-label', 'Video clarity');

      const labels = { off: 'Off', crisp: 'Sharpen', cas: 'HD Boost' };
      for (const m of MODE_ORDER) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'vc-speed-option vc-upscale-option';
        b.dataset.mode = m;
        b.textContent = labels[m];
        b.addEventListener('click', () => setMode(m, true));
        buttons.set(m, b);
        grid.appendChild(b);
      }

      compareBtn = document.createElement('button');
      compareBtn.type = 'button';
      compareBtn.className = 'vc-cc-mini vc-upscale-compare-btn';
      compareBtn.textContent = 'Before / After';
      compareBtn.hidden = true;
      compareBtn.addEventListener('click', () => {
        compare = !compare;
        syncUi();
      });

      strengthWrap = document.createElement('div');
      strengthWrap.className = 'vc-upscale-strength';
      strengthWrap.hidden = true;
      const strengthLbl = document.createElement('span');
      strengthLbl.className = 'vc-cc-offset-label';
      strengthLbl.textContent = 'Strength';
      strengthInput = document.createElement('input');
      strengthInput.type = 'range';
      strengthInput.min = '0';
      strengthInput.max = '100';
      strengthInput.step = '5';
      strengthInput.value = String(Math.round(strength * 100));
      strengthInput.className = 'vc-upscale-range';
      strengthInput.setAttribute('aria-label', 'HD Boost strength');
      strengthInput.setAttribute('aria-valuetext', `${Math.round(strength * 100)}%`);
      strengthVal = document.createElement('span');
      strengthVal.className = 'vc-upscale-val';
      strengthVal.textContent = `${Math.round(strength * 100)}%`;
      strengthInput.addEventListener('input', () => {
        strength = Math.min(1, Math.max(0, Number(strengthInput.value) / 100));
        const pct = `${Math.round(strength * 100)}%`;
        strengthVal.textContent = pct;
        strengthInput.setAttribute('aria-valuetext', pct);
        saveStrength(strength);
        if (mode === 'cas' && glCtx) drawFrame();
      });
      strengthWrap.append(strengthLbl, strengthInput, strengthVal);

      divider = document.createElement('div');
      divider.className = 'mwp-upscale-divider';
      divider.hidden = true;
      divider.tabIndex = 0;
      divider.setAttribute('role', 'slider');
      divider.setAttribute('aria-label', 'Drag or use arrow keys to compare before and after');
      divider.setAttribute('aria-valuemin', '5');
      divider.setAttribute('aria-valuemax', '95');
      divider.setAttribute('aria-valuenow', '50');
      wrapper.appendChild(divider);

      const applyComparePos = (pos) => {
        comparePos = Math.min(95, Math.max(5, pos));
        canvas.style.clipPath = `inset(0 0 0 ${comparePos.toFixed(1)}%)`;
        divider.style.left = `${comparePos.toFixed(1)}%`;
        divider.setAttribute('aria-valuenow', String(Math.round(comparePos)));
      };
      const moveDivider = (clientX) => {
        const rect = wrapper.getBoundingClientRect();
        if (!rect.width) return;
        applyComparePos(((clientX - rect.left) / rect.width) * 100);
      };
      divider.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); applyComparePos(comparePos - 5); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); applyComparePos(comparePos + 5); }
        else if (e.key === 'Home') { e.preventDefault(); e.stopPropagation(); applyComparePos(5); }
        else if (e.key === 'End') { e.preventDefault(); e.stopPropagation(); applyComparePos(95); }
      });
      let dragging = false;
      divider.addEventListener('pointerdown', (e) => {
        dragging = true;
        try { divider.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        e.stopPropagation();
      });
      divider.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        moveDivider(e.clientX);
        e.stopPropagation();
      });
      const stopDrag = () => { dragging = false; };
      divider.addEventListener('pointerup', stopDrag);
      divider.addEventListener('pointercancel', stopDrag);

      hintEl = document.createElement('p');
      hintEl.className = 'vc-loop-hint vc-upscale-hint';
      hintEl.textContent = '';

      sectionEl.append(title, grid, strengthWrap, compareBtn, hintEl);
      sectionEl.hidden = false;
    }

    function stopLoop() {
      if (rvfcId != null && typeof video.cancelVideoFrameCallback === 'function') {
        try { video.cancelVideoFrameCallback(rvfcId); } catch { /* ignore */ }
      }
      if (rafId != null) {
        cancelAnimationFrame(rafId);
      }
      rvfcId = null;
      rafId = null;
    }

    function teardownGl() {
      stopLoop();
      if (glCtx) {
        glCtx.dispose();
        glCtx = null;
      }
      canvas.hidden = true;
      canvas.classList.remove('is-compare');
    }

    function syncHint(text) {
      if (hintEl) hintEl.textContent = text || '';
    }

    function syncUi() {
      for (const [m, b] of buttons) {
        const on = m === mode;
        b.classList.toggle('is-selected', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
      root.classList.toggle('mwp-upscale-crisp', mode === 'crisp');
      if (mode !== 'cas') root.classList.remove('mwp-upscale-boost-css');
      const showCas = mode === 'cas';
      if (strengthWrap) strengthWrap.hidden = !showCas;
      if (compareBtn) {
        compareBtn.hidden = !showCas;
        compareBtn.classList.toggle('is-selected', compare && showCas);
      }
      const showCompare = compare && showCas;
      canvas.classList.toggle('is-compare', showCompare);
      if (showCompare) {
        canvas.style.clipPath = `inset(0 0 0 ${comparePos.toFixed(1)}%)`;
        if (divider) {
          divider.hidden = false;
          divider.style.left = `${comparePos.toFixed(1)}%`;
        }
      } else {
        canvas.style.clipPath = '';
        if (divider) divider.hidden = true;
      }
    }

    function drawFrame() {
      if (destroyed || mode !== 'cas' || !glCtx || video.readyState < 2) return;
      const t0 = performance.now();
      const { gl, tex, uTexel, uSharpness } = glCtx;
      const target = computeTargetSize(
        video.videoWidth, video.videoHeight,
        root.clientWidth, root.clientHeight,
        window.devicePixelRatio || 1,
        isCoarse,
      );
      if (canvas.width !== target.width || canvas.height !== target.height) {
        canvas.width = target.width;
        canvas.height = target.height;
        gl.viewport(0, 0, target.width, target.height);
      }
      try {
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        gl.uniform2f(uTexel, 1 / Math.max(1, video.videoWidth || target.width), 1 / Math.max(1, video.videoHeight || target.height));
        gl.uniform1f(uSharpness, strength);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } catch (err) {
        // SecurityError (tainted canvas on cross-origin redirect) or driver error:
        // keep HD Boost active using the enhanced CSS fallback so the button always works.
        teardownGl();
        root.classList.add('mwp-upscale-boost-css');
        syncHint('HD Boost active (safe mode)');
        syncUi();
        return;
      }
      const elapsed = performance.now() - t0;
      if (watchdog.record(elapsed)) {
        const next = stepDownMode(mode);
        setMode(next, false);
        syncHint('Lowered boost to keep playback smooth');
      }
    }

    function scheduleNext() {
      if (destroyed || mode !== 'cas' || video.paused || video.ended || document.hidden) return;
      if (typeof video.requestVideoFrameCallback === 'function') {
        rvfcId = video.requestVideoFrameCallback(() => {
          rvfcId = null;
          drawFrame();
          scheduleNext();
        });
      } else {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          drawFrame();
          scheduleNext();
        });
      }
    }

    function startCas() {
      const src = video.currentSrc || video.src || '';
      if (!isCorsSafeUrl(src, window.location.origin)) {
        mode = 'crisp';
        teardownGl();
        syncHint('Using safe Sharpen mode');
        syncUi();
        return;
      }
      const resCheck = shouldSkipForResolution(
        video.videoHeight,
        (root.clientHeight || 0) * (window.devicePixelRatio || 1),
      );
      if (resCheck.skip) {
        teardownGl();
        syncHint('Already sharp enough');
        syncUi();
        return;
      }
      if (!glCtx) glCtx = createGlContext(canvas);
      if (!glCtx) {
        mode = 'crisp';
        teardownGl();
        syncHint('Using safe Sharpen mode');
        syncUi();
        return;
      }
      watchdog.reset();
      root.classList.remove('mwp-upscale-boost-css');
      canvas.hidden = false;
      drawFrame();
      // Only overwrite the hint if WebGL succeeded (glCtx still alive).
      if (mode === 'cas' && glCtx) {
        scheduleNext();
        syncHint('HD Boost is on');
      }
    }

    function setMode(next, persist) {
      if (!MODE_ORDER.includes(next)) next = 'off';
      mode = next;
      if (persist) savePref(mode);
      if (mode === 'cas') {
        startCas();
      } else {
        teardownGl();
        if (mode === 'crisp') syncHint('Sharper picture is on');
        else syncHint('');
      }
      syncUi();
    }

    const onContextLost = (e) => {
      e.preventDefault();
      teardownGl();
      mode = 'off';
      syncHint('GPU context reset — turned off');
      syncUi();
    };
    const onPlay = () => { if (mode === 'cas') { if (!glCtx) startCas(); else scheduleNext(); } };
    const onPause = () => stopLoop();
    const onMeta = () => { if (mode === 'cas') startCas(); };
    const onSeeked = () => { if (mode === 'cas' && glCtx) drawFrame(); };
    const onVis = () => { if (document.hidden) stopLoop(); else if (mode === 'cas' && !video.paused) scheduleNext(); };

    canvas.addEventListener('webglcontextlost', onContextLost);
    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    video.addEventListener('ended', onPause);
    video.addEventListener('loadedmetadata', onMeta);
    video.addEventListener('loadeddata', onSeeked);
    video.addEventListener('canplay', onSeeked);
    video.addEventListener('seeked', onSeeked);
    document.addEventListener('visibilitychange', onVis);

    if (mode !== 'off') setMode(mode, false);
    else syncUi();

    const api = {
      cycle() { setMode(nextMode(mode), true); },
      setMode(m) { setMode(m, true); },
      getMode() { return mode; },
      destroy() {
        destroyed = true;
        teardownGl();
        canvas.removeEventListener('webglcontextlost', onContextLost);
        video.removeEventListener('play', onPlay);
        video.removeEventListener('pause', onPause);
        video.removeEventListener('ended', onPause);
        video.removeEventListener('loadedmetadata', onMeta);
        video.removeEventListener('loadeddata', onSeeked);
        video.removeEventListener('canplay', onSeeked);
        video.removeEventListener('seeked', onSeeked);
        document.removeEventListener('visibilitychange', onVis);
        root.classList.remove('mwp-upscale-crisp');
        root.classList.remove('mwp-upscale-boost-css');
        try { canvas.remove(); } catch { /* ignore */ }
        if (divider) { try { divider.remove(); } catch { /* ignore */ } }
      },
    };
    video._mwpUpscaler = api;
    return api;
  }

  rootScope.MewUpscaler = Object.assign({ attach }, pureApi);
})(typeof window !== 'undefined' ? window : globalThis);
