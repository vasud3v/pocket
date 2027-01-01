(function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   *  MewPocket Vault — page controller
   *  Reads /api/vault/*, renders the page, mints tickets just in time.
   *  No dependencies; build DOM nodes with textContent only.
   * ------------------------------------------------------------------ */

  var root = document.querySelector('[data-vault-app]');
  if (!root) return;

  var $ = function (id) { return document.getElementById(id); };

  var ACTIVE_TRANSFER_STATES = { queued: 1, fetching: 1, uploading: 1, finalizing: 1 };
  var EXISTS_ITEM_STATES = { queued: 1, fetching: 1 };
  var MEDIA_EXT = {
    mp4: 'video', m4v: 'video', webm: 'video', mov: 'video', ogv: 'video', mkv: 'video', avi: 'video', ts: 'video',
    mp3: 'audio', m4a: 'audio', wav: 'audio', ogg: 'audio', oga: 'audio', flac: 'audio', aac: 'audio', opus: 'audio',
    jpg: 'image', jpeg: 'image', png: 'image', gif: 'image', webp: 'image', avif: 'image', bmp: 'image'
  };
  var POLL_FAST = 2000;
  var POLL_SLOW = 10000;
  var MAX_POLL_ERRORS = 3;

  var state = {
    usage: null,
    usagePlan: null,
    plans: [],
    transfers: [],
    items: [],
    itemIds: [],
    tab: 'library',
    query: '',
    itemsLoading: false,
    itemSignature: '',
    pollTimer: null,
    pollBusy: false,
    pollErrors: 0,
    itemPollOnly: false,
    toastTimer: null,
    formBusy: false,
    formErrorRetry: null,
    pollStartedAt: 0
  };

  var player = {
    open: false,
    item: null,
    file: null,
    mediaKind: null,
    media: null,
    seq: 0,
    retryUsed: false,
    expiresAt: 0,
    refreshTimer: null
  };

  var pendingTransfers = {};
  var pendingSeq = 0;
  var transferRows = {};
  var transferSamples = {}; // id -> { bytes, at, bps }
  var DISMISSED_KEY = 'mewpocket.vault.dismissed';

  function readDismissed() {
    try {
      var parsed = JSON.parse(localStorage.getItem(DISMISSED_KEY) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) { return []; }
  }

  function dismissTransfer(id) {
    if (!id) return;
    var list = readDismissed();
    if (list.indexOf(id) < 0) list.push(id);
    if (list.length > 200) list = list.slice(list.length - 200);
    try { localStorage.setItem(DISMISSED_KEY, JSON.stringify(list)); } catch (e) { /* ignore */ }
    renderTransfers();
  }

  function retryTransfer(t) {
    if (!t || !t.id) return;
    api('/api/vault/transfers/' + encodeURIComponent(t.id) + '/retry', {
      method: 'POST',
      body: {},
    }).then(function () {
      announce('Retrying transfer — resuming from where it left off…', 'good');
      refreshAll();
    }).catch(function (err) {
      announce(describeError(err, 'transfer') || 'Could not retry this transfer.', 'bad');
    });
  }
  var confirmAction = null;
  var searchTimer = null;

  /* ------------------------------------------------------------------ *
   *  Small helpers
   * ------------------------------------------------------------------ */

  function el(tag, props, children) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (key) {
        var value = props[key];
        if (value == null || value === false) return;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'dataset') {
          Object.keys(value).forEach(function (k) { node.dataset[k] = value[k]; });
        } else if (key.slice(0, 2) === 'on' && typeof value === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (key === 'attrs') {
          Object.keys(value).forEach(function (k) {
            if (value[k] == null || value[k] === false) return;
            node.setAttribute(k, value[k] === true ? '' : value[k]);
          });
        } else if (key in node) {
          node[key] = value;
        } else {
          node.setAttribute(key, value);
        }
      });
    }
    (children || []).forEach(function (child) {
      if (child == null || child === false) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  }

  function svgIcon(name, cls) {
    var icons = {
      play: ['polygon', { points: '6 4 20 12 6 20 6 4' }],
      download: [['path', { d: 'M12 3v12' }], ['path', { d: 'm7 10 5 5 5-5' }], ['path', { d: 'M5 21h14' }]],
      trash: [['path', { d: 'M4 7h16' }], ['path', { d: 'M9 7V4h6v3' }], ['path', { d: 'M6 7l1 13h10l1-13' }], ['path', { d: 'M10 11v6M14 11v6' }]],
      restore: [['path', { d: 'M3 12a9 9 0 1 0 3-6.7' }], ['path', { d: 'M3 4v5h5' }]],
      x: [['path', { d: 'M6 6l12 12M18 6 6 18' }]],
      music: [['path', { d: 'M9 18V5l10-2v13' }], ['circle', { cx: '6', cy: '18', r: '3' }], ['circle', { cx: '16', cy: '16', r: '3' }]],
      file: [['path', { d: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z' }], ['path', { d: 'M14 3v6h6' }]],
      film: [['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }], ['path', { d: 'M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4' }]]
    };
    var def = icons[name] || icons.file;
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'icon' + (cls ? ' ' + cls : ''));
    var parts = Array.isArray(def[0]) ? def : [def];
    parts.forEach(function (part) {
      var shape = document.createElementNS(ns, part[0]);
      Object.keys(part[1] || {}).forEach(function (attr) { shape.setAttribute(attr, part[1][attr]); });
      svg.appendChild(shape);
    });
    return svg;
  }

  function uid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return 'id-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  }

  function num() {
    for (var i = 0; i < arguments.length; i += 1) {
      var v = arguments[i];
      if (v == null || v === '') continue;
      var n = typeof v === 'number' ? v : Number(v);
      if (Number.isFinite(n)) return n;
    }
    return null;
  }

  function isActiveTransfer(t) {
    return Boolean(t && ACTIVE_TRANSFER_STATES[t.state]);
  }

  function isActiveItem(item) {
    return Boolean(item && EXISTS_ITEM_STATES[item.status]);
  }

  function formatBytes(value) {
    var n = num(value);
    if (n == null) return '—';
    if (n < 1024) return Math.max(0, Math.round(n)) + ' B';
    var units = ['KB', 'MB', 'GB', 'TB'];
    var v = n / 1024;
    var i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    var digits = v >= 100 ? 0 : v >= 10 ? 1 : 2;
    return v.toFixed(digits).replace(/\.0+$|(\.\d*?)0+$/, '$1') + ' ' + units[i];
  }

  function parseDate(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number') {
      var ms = value < 1e12 ? value * 1000 : value;
      var d = new Date(ms);
      return isNaN(d.getTime()) ? null : d;
    }
    var parsed = new Date(value);
    if (!isNaN(parsed.getTime())) return parsed;
    // SQLite style "YYYY-MM-DD HH:MM:SS" (UTC)
    if (/^\d{4}-\d{2}-\d{2} /.test(String(value))) {
      var asUtc = new Date(String(value).replace(' ', 'T') + 'Z');
      if (!isNaN(asUtc.getTime())) return asUtc;
    }
    return null;
  }

  function formatDate(value) {
    var d = parseDate(value);
    if (!d) return null;
    try {
      return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    } catch (e) { return d.toISOString().slice(0, 10); }
  }

  function formatDateTime(value) {
    var d = parseDate(value);
    if (!d) return null;
    try {
      return d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch (e) { return d.toISOString().slice(0, 16).replace('T', ' '); }
  }

  function formatPrice(cents) {
    var n = num(cents);
    if (n == null) return '—';
    if (n === 0) return 'Free';
    return '$' + (n / 100).toFixed(2);
  }

  function plural(n, one, many) {
    return n === 1 ? one : (many || one + 's');
  }

  /* ------------------------------------------------------------------ *
   *  API + error mapping
   * ------------------------------------------------------------------ */

  function ApiError(status, code, message, retryable) {
    this.name = 'ApiError';
    this.status = status || 0;
    this.code = code || 'unknown';
    this.retryable = retryable != null ? Boolean(retryable) : (status === 0 || status === 429 || status >= 500);
    this.message = message || '';
  }
  ApiError.prototype = Object.create(Error.prototype);
  ApiError.prototype.constructor = ApiError;

  function api(path, options) {
    var opts = options || {};
    var headers = { Accept: 'application/json' };
    var init = { method: opts.method || 'GET', credentials: 'same-origin', headers: headers };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    }
    return fetch(path, init).then(function (res) {
      var contentType = res.headers.get('content-type') || '';
      var parse = contentType.indexOf('json') !== -1 || res.status === 204
        ? res.json().catch(function () { return null; })
        : res.text().catch(function () { return null; });
      return parse.then(function (data) {
        if (res.ok) return data == null ? {} : data;
        var env = data && data.error ? data.error : null;
        if (!env && data && typeof data === 'object') env = data;
        throw new ApiError(
          res.status,
          env && env.code ? env.code : 'http_' + res.status,
          env && env.message ? env.message : '',
          env && typeof env.retryable === 'boolean' ? env.retryable : undefined
        );
      });
    }, function () {
      throw new ApiError(0, 'network', '', true);
    });
  }

  var ERROR_COPY = {
    invalid_url: 'That does not look like a valid file or magnet link. Check the address and try again.',
    blocked_target: 'That link is not allowed. The vault only accepts public file addresses.',
    quota_exceeded: 'This file would go over your monthly fetch allowance. It will be available again when your period resets.',
    storage_exceeded: 'There is not enough storage left for this file. Move something to the trash or clear old files.',
    too_many_transfers: 'You already have the maximum number of transfers running. Wait for one to finish before adding another.',
    plan_required: 'Your account needs a storage plan before you can add files.',
    not_found: 'That item is no longer available. It may have been deleted or removed.',
    cancelled: 'The transfer was cancelled.',
    source_unavailable: 'The source did not respond in a usable way. Try the link again later.',
    too_large: 'This file is larger than the limit for your plan.',
    empty_file: 'The link points to an empty file, so there is nothing to save.',
    storage_unavailable: 'The vault had a problem saving the file. Try again in a moment.',
    invalid_selection: 'Select at least one valid file from this item.',
    invalid_album: 'Choose an album for these files.',
    album_full: 'That album is full. Remove a file from it or choose another album.',
    unsupported_ed2k: 'That is an eD2k/eMule link, not a BitTorrent magnet. Use a magnet:? link, a .torrent file/URL, or a direct http(s):// URL.'
  };

  function describeError(error, cat) {
    var category = cat || 'generic';
    var code = error && error.code ? error.code : 'unknown';
    var status = error && error.status ? error.status : 0;

    if (code === 'unsupported_ed2k' && error && error.message) {
      return error.message;
    }
    if (code === 'source_unavailable' && error && error.message && /no active seeders|0 seeders|dead torrent|torrent download stalled/i.test(error.message)) {
      return error.message;
    }

    if (code === 'storage_rejected') {
      return 'Storage denied the upload — the bucket may be full or read-only.';
    }
    if (code === 'auth_required' || status === 401) {
      return category === 'form'
        ? 'Your session has expired. Sign in again in another tab, then retry.'
        : 'Your session has expired. Sign in again to continue.';
    }
    if (status === 403) return 'You do not have permission to do that. If this seems wrong, sign in again.';
    if (status === 429 || code === 'rate_limited') {
      return 'Too many requests just now. Give it a few seconds and try again.';
    }
    if (ERROR_COPY[code]) return ERROR_COPY[code];
    if (status === 404) return 'We could not find that. It may have been removed.';
    if (status === 409) return 'That could not be done because the item changed. Refresh and try again.';
    if (status === 0) return 'The vault could not be reached. Check your connection and try again.';
    if (status >= 500) return 'The vault had a problem on its side. Try again in a moment.';
    return 'Something went wrong. Try again in a moment.';
  }

  function announce(text, tone) {
    var toast = $('toast');
    if (!toast) return;
    clearTimeout(state.toastTimer);
    toast.textContent = text;
    toast.dataset.tone = tone || '';
    toast.classList.add('show');
    state.toastTimer = setTimeout(function () { toast.classList.remove('show'); }, 4200);
  }

  /* ------------------------------------------------------------------ *
   *  Usage + plans
   * ------------------------------------------------------------------ */

  function findPlanRow(code) {
    if (!code) return null;
    for (var i = 0; i < state.plans.length; i += 1) {
      if (state.plans[i].code === code) return state.plans[i];
    }
    return null;
  }

  function planCodeFrom(value) {
    if (value == null) return null;
    if (typeof value === 'string') return value;
    if (typeof value === 'object') {
      return value.code || value.plan_code || value.id || value.name || null;
    }
    return null;
  }

  function planNameOf(code, fallback) {
    var row = findPlanRow(code);
    if (row && row.display_name) return row.display_name;
    if (row && row.name) return row.name;
    if (fallback && typeof fallback === 'object') {
      return fallback.display_name || fallback.name || fallback.label || code || 'Plan';
    }
    if (fallback) return String(fallback);
    return code || 'Plan';
  }

  function normaliseUsage(raw) {
    var u = raw || {};
    var limits = (u.limits && typeof u.limits === 'object') ? u.limits : {};
    var planObj = (u.plan && typeof u.plan === 'object') ? u.plan : null;
    var code = planCodeFrom(u.plan) || planCodeFrom(u.plan_code) || planCodeFrom(limits.plan) || null;
    var row = findPlanRow(code);

    var fetched = num(u.fetchedBytes, u.fetched_bytes, limits.fetchedBytes, limits.fetched_bytes) || 0;
    var reserved = num(u.reservedBytes, u.reserved_bytes, limits.reservedBytes, limits.reserved_bytes) || 0;
    var monthlyLimit = num(
      u.monthlyFetchBytes, u.monthly_fetch_bytes, limits.monthlyFetchBytes, limits.monthly_fetch_bytes,
      row && row.monthly_fetch_bytes, planObj && planObj.monthly_fetch_bytes
    );
    var softLimit = num(
      u.softFetchBytes, u.soft_fetch_bytes, limits.softFetchBytes, limits.soft_fetch_bytes,
      row && row.soft_fetch_bytes, planObj && planObj.soft_fetch_bytes
    );

    var storageUsed = null;
    if (u.storageUsedBytes != null || u.storage_used_bytes != null || limits.storageUsedBytes != null) {
      storageUsed = num(u.storageUsedBytes, u.storage_used_bytes, limits.storageUsedBytes, limits.storage_used_bytes);
    } else if (u.storageBytes != null && !(row || planObj || limits.storage_bytes != null)) {
      // Older shape where storageBytes meant "used".
      storageUsed = num(u.storageBytes);
    } else if (u.storageBytes != null && (row || planObj || limits.storage_bytes != null)) {
      storageUsed = 0;
    }
    if (storageUsed == null) storageUsed = 0;

    var storageLimit = num(
      u.storageLimitBytes, u.storage_limit_bytes, limits.storageBytes, limits.storage_bytes,
      row && row.storage_bytes, planObj && planObj.storage_bytes
    );
    if (storageLimit == null && u.storageBytes != null && u.storageUsedBytes == null) {
      storageLimit = num(u.storageBytes);
    }

    var remaining = num(u.remainingBytes, u.remaining_bytes);
    if (remaining == null && monthlyLimit != null) remaining = Math.max(0, monthlyLimit - fetched - reserved);

    return {
      code: code,
      planName: planNameOf(code, planObj || u.plan),
      fetched: fetched,
      reserved: reserved,
      monthlyLimit: monthlyLimit,
      softLimit: softLimit,
      remaining: remaining,
      storageUsed: storageUsed,
      storageLimit: storageLimit,
      deliveryBps: num(u.deliveryBps, u.delivery_bps, limits.deliveryBps, limits.delivery_bps, row && row.delivery_bps),
      periodKey: u.periodKey || u.period_key || (u.period && (u.period.key || u.period.start)) || null,
      throttled: Boolean(u.throttled)
    };
  }

  function setMeter(barId, meterId, ratio) {
    var bar = $(barId);
    var meter = $(meterId);
    if (!bar || !meter) return;
    if (ratio == null || !Number.isFinite(ratio)) {
      bar.style.width = '0%';
      meter.setAttribute('aria-valuenow', '0');
      meter.classList.remove('over');
      return;
    }
    var clamped = Math.max(0, Math.min(1, ratio));
    bar.style.width = (clamped * 100).toFixed(1) + '%';
    meter.setAttribute('aria-valuenow', String(Math.round(clamped * 100)));
    meter.classList.toggle('over', ratio >= 1);
  }

  function renderUsage() {
    var u = state.usage;
    if (!u) return;
    $('usagePlan').textContent = u.planName;
    var periodLabel = 'This period';
    if (u.periodKey) {
      var pk = String(u.periodKey);
      if (/^\d{12,15}$/.test(pk)) {
        var pd = new Date(Number(pk));
        if (!isNaN(pd.getTime())) {
          periodLabel = 'This period · since ' + pd.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        }
      } else {
        periodLabel = 'This period · ' + pk;
      }
    }
    $('usagePeriod').textContent = periodLabel;

    var fetchTotal = u.monthlyLimit;
    var fetchUsed = u.fetched;
    var reserved = u.reserved;
    var fetchLeft = u.remaining;
    if (fetchLeft != null) {
      $('fetchLeft').replaceChildren(document.createTextNode(formatBytes(fetchLeft)), el('small', { text: 'left' }));
    } else {
      $('fetchLeft').textContent = '—';
    }

    var ratio = null;
    if (fetchTotal != null && fetchTotal > 0) ratio = (fetchUsed + reserved) / fetchTotal;
    else if (fetchTotal != null && fetchTotal === 0) ratio = 1;
    setMeter('fetchBar', 'fetchMeter', ratio);

    var parts = [formatBytes(fetchUsed) + ' used'];
    if (reserved > 0) parts.push(formatBytes(reserved) + ' reserved');
    if (fetchTotal != null) parts.push('of ' + formatBytes(fetchTotal));
    else parts.push('limits unavailable');
    $('fetchNote').textContent = parts.join(' · ');

    // storage
    var storageLimit = u.storageLimit;
    var storageUsed = u.storageUsed;
    $('storageUsed').replaceChildren(document.createTextNode(formatBytes(storageUsed)));
    var storageRatio = storageLimit != null && storageLimit > 0 ? storageUsed / storageLimit : null;
    setMeter('storageBar', 'storageMeter', storageRatio);
    if (storageLimit != null && storageLimit > 0) {
      $('storageNote').textContent = formatBytes(storageLimit - storageUsed) + ' free of ' + formatBytes(storageLimit) + ' · trashed files count until purged';
    } else if (storageLimit === 0) {
      $('storageNote').textContent = 'Your plan does not include storage.';
    } else {
      $('storageNote').textContent = 'Storage used · limit unavailable';
    }

    var note = $('usageNote');
    var noteParts = ['Caps are enforced by the server when you add files.'];
    if (u.deliveryBps != null && u.deliveryBps > 0) noteParts.push('Delivery is capped at ' + formatBytes(u.deliveryBps) + '/s.');
    note.textContent = noteParts.join(' ');
    note.classList.remove('warn');
    if (u.throttled) {
      note.textContent = 'Delivery is currently slowed for this period. Caps are enforced by the server.';
      note.classList.add('warn');
    } else if (u.softLimit != null && u.softLimit > 0 && (fetchUsed + reserved) >= u.softLimit) {
      note.textContent = 'You have passed the soft fetch level for this period. New fetches may be slowed once you go over the hard limit.';
      note.classList.add('warn');
    }
  }

  function loadUsage(silent) {
    return api('/api/vault/usage').then(function (data) {
      state.usage = normaliseUsage(data);
      renderUsage();
      hideError('usageError');
      return state.usage;
    }).catch(function (err) {
      if (!silent || !state.usage) {
        showError('usageError', 'usageErrorText', describeError(err, 'usage'));
      }
      return null;
    });
  }

  function loadPlans() {
    return api('/api/vault/plans').then(function (data) {
      var rows = data && (data.plans || data.items);
      if (Array.isArray(rows)) {
        state.plans = rows;
        renderPlans();
        if (state.usage) {
          state.usage.planName = planNameOf(state.usage.code, state.usage.planName);
          renderUsage();
        }
      }
      return rows;
    }).catch(function () {
      var list = $('planList');
      if (list && !state.plans.length) {
        list.replaceChildren(el('p', { class: 'plans-error', text: 'Plan details are unavailable right now. Your limits still apply. Try refreshing in a moment.' }));
      }
    });
  }

  function renderPlans() {
    var list = $('planList');
    if (!list) return;
    var kept = state.plans.filter(function (p) { return p && typeof p === 'object'; });
    if (!kept.length) {
      list.replaceChildren(el('p', { class: 'plans-error', text: 'Plan details are unavailable right now. Your limits still apply.' }));
      return;
    }
    var frag = document.createDocumentFragment();
    kept.forEach(function (plan) {
      var current = state.usage && plan.code && state.usage.code === plan.code;
      var name = plan.display_name || plan.name || plan.code || 'Plan';
      var card = el('article', { class: 'plan-card' + (current ? ' current' : '') }, [
        el('div', { class: 'plan-name' }, [
          el('h3', { text: name }),
          current ? el('span', { class: 'plan-tag', text: 'Current' }) : null
        ]),
        el('p', { class: 'plan-price' }, [
          document.createTextNode(formatPrice(plan.price_cents)),
          num(plan.price_cents) > 0 ? el('small', { text: '/month' }) : null
        ]),
        el('ul', { class: 'plan-list' }, [
          plan.monthly_fetch_bytes != null
            ? el('li', { text: formatBytes(plan.monthly_fetch_bytes) + ' fetched each period' })
            : null,
          plan.storage_bytes != null
            ? el('li', { text: formatBytes(plan.storage_bytes) + ' of storage' })
            : null,
          plan.max_file_bytes != null
            ? el('li', { text: 'Up to ' + formatBytes(plan.max_file_bytes) + ' per file' })
            : null,
          plan.max_active_transfers != null
            ? el('li', { text: String(plan.max_active_transfers) + ' ' + plural(Number(plan.max_active_transfers), 'transfer') + ' at once' })
            : null,
          plan.delivery_bps != null && plan.delivery_bps > 0
            ? el('li', { text: 'Delivery up to ' + formatBytes(plan.delivery_bps) + '/s' })
            : null
        ])
      ]);
      frag.appendChild(card);
    });
    list.replaceChildren(frag);
  }

  /* ------------------------------------------------------------------ *
   *  Error display helpers
   * ------------------------------------------------------------------ */

  function showError(boxId, textId, message) {
    var box = $(boxId);
    var text = $(textId);
    if (!box || !text) return;
    text.textContent = message;
    box.hidden = false;
  }

  function hideError(boxId) {
    var box = $(boxId);
    if (box) box.hidden = true;
  }

  function showGlobalError(err) {
    var box = $('globalError');
    var text = $('globalErrorText');
    if (!box || !text) return;
    if (err && (err.status === 401 || err.code === 'auth_required')) {
      text.textContent = 'Your session has expired. Sign in again to use your vault.';
      box.hidden = false;
    }
  }

  function hideGlobalError() {
    var box = $('globalError');
    if (box) box.hidden = true;
  }

  /* ------------------------------------------------------------------ *
   *  Transfers
   * ------------------------------------------------------------------ */

  function normaliseTransfer(raw) {
    var t = raw || {};
    return {
      id: t.id || t.transfer_id || null,
      itemId: t.itemId != null ? t.itemId : (t.item_id != null ? t.item_id : null),
      kind: t.kind || null,
      sourceUrl: t.sourceUrl || t.source_url || null,
      requestedName: t.requestedName || t.requested_name || null,
      maxBytes: num(t.maxBytes, t.max_bytes),
      totalBytes: num(t.totalBytes, t.total_bytes),
      reservedBytes: num(t.reservedBytes, t.reserved_bytes),
      state: String(t.state || t.status || 'queued').toLowerCase(),
      bytesFetched: num(t.bytesFetched, t.bytes_fetched) || 0,
      errorCode: t.errorCode || t.error_code || null,
      errorMessage: t.errorMessage || t.error_message || null,
      cancelRequested: Boolean(t.cancelRequested != null ? t.cancelRequested : t.cancel_requested),
      createdAt: t.createdAt || t.created_at || null,
      raw: t
    };
  }

  function transferLabel(t) {
    if (t.requestedName) return t.requestedName;
    if (t.sourceUrl) {
      var raw = String(t.sourceUrl).trim();
      if (/^magnet:\?/i.test(raw)) {
        try {
          var mp = new URL(raw);
          var dn = mp.searchParams.get('dn');
          if (dn) return dn;
          var xt = mp.searchParams.get('xt') || '';
          var m = /urn:btih:([a-z0-9]+)/i.exec(xt);
          if (m) return 'Magnet ' + m[1].slice(0, 8);
        } catch (e) { /* fall through */ }
        return 'Magnet download';
      }
      try {
        var u = new URL(raw);
        var base = u.pathname.split('/').filter(Boolean).pop();
        if (base) { try { return decodeURIComponent(base); } catch (e) { return base; } }
        if (u.hostname) return u.hostname;
      } catch (e) { return raw; }
    }
    return 'File';
  }

  function transferStateLabel(t) {
    if (t.state === 'queued') return 'Waiting';
    if (t.state === 'fetching') return 'Downloading';
    if (t.state === 'uploading') return 'Saving';
    if (t.state === 'finalizing') return 'Finishing';
    if (t.state === 'failed') return 'Failed';
    if (t.state === 'cancelled') return 'Cancelled';
    return t.state;
  }

  function transferProgress(t) {
    // Use the real discovered file size, never maxBytes (which is the plan cap
    // such as 2 GiB or 50 GiB and made progress bars look stuck at 0%).
    var total = t.totalBytes;
    var fetched = t.bytesFetched || 0;
    if (total != null && total > 0) return Math.max(0, Math.min(1, fetched / total));
    return null;
  }

  function createTransferRow(t, pending) {
    var name = transferLabel(t);
    var iconName = t.kind === 'upload' ? 'file' : 'download';
    var icon = svgIcon(iconName, 'transfer-svg');
    var iconWrap = el('span', { class: 'transfer-icon', attrs: { 'aria-hidden': 'true' } }, [icon]);
    var nameEl = el('span', { class: 'transfer-name', text: name, attrs: { title: name } });
    var stateEl = el('span', { class: 'transfer-state', text: pending ? 'Starting' : transferStateLabel(t) });
    var bar = el('span');
    var meter = el('div', { class: 'meter', attrs: { role: 'progressbar', 'aria-label': 'Transfer progress for ' + name, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' } }, [bar]);
    var metaLeft = el('span', { class: 'transfer-meta-left' });
    var metaRight = el('span', { class: 'transfer-meta-right' });
    var meta = el('div', { class: 'transfer-meta' }, [metaLeft, metaRight]);
    var main = el('div', { class: 'transfer-main' }, [el('div', { class: 'transfer-top' }, [nameEl, stateEl]), meter, meta]);
    var actions = el('div', { class: 'transfer-actions' });
    var row = el('li', { class: 'transfer', dataset: { state: pending ? 'queued' : t.state } }, [iconWrap, main, actions]);

    if (!pending) {
      var cancelBtn = el('button', {
        type: 'button', class: 'btn ghost small', text: t.cancelRequested ? 'Cancelling…' : 'Cancel'
      });
      cancelBtn.disabled = t.cancelRequested;
      cancelBtn.addEventListener('click', function () { cancelTransfer(t, cancelBtn); });
      actions.appendChild(cancelBtn);

      var retryBtn = el('button', { type: 'button', class: 'btn ghost small', text: 'Retry' });
      retryBtn.hidden = t.state !== 'failed';
      retryBtn.addEventListener('click', function () { retryTransfer(t); });
      actions.appendChild(retryBtn);

      var dismissBtn = el('button', { type: 'button', class: 'btn quiet small', text: 'Dismiss' });
      dismissBtn.hidden = t.state !== 'failed';
      dismissBtn.addEventListener('click', function () { dismissTransfer(t.id); });
      actions.appendChild(dismissBtn);
    }

    var refs = {
      row: row, nameEl: nameEl, stateEl: stateEl, bar: bar, meter: meter,
      metaLeft: metaLeft, metaRight: metaRight, actions: actions, pending: Boolean(pending),
      cancelBtn: null, retryBtn: null, dismissBtn: null
    };
    if (!pending) {
      var btns = actions.querySelectorAll('button');
      refs.cancelBtn = btns[0] || null;
      refs.retryBtn = btns[1] || null;
      refs.dismissBtn = btns[2] || null;
    }
    return refs;
  }

  function formatEta(seconds) {
    if (!isFinite(seconds) || seconds <= 0) return '';
    var s = Math.round(seconds);
    if (s < 60) return '~' + s + 's left';
    var m = Math.floor(s / 60);
    if (m < 60) return '~' + m + 'm ' + (s % 60) + 's left';
    var h = Math.floor(m / 60);
    return '~' + h + 'h ' + (m % 60) + 'm left';
  }

  function updateSpeedSample(t) {
    if (!t || !t.id || !isActiveTransfer(t)) {
      if (t && t.id) delete transferSamples[t.id];
      return 0;
    }
    var now = Date.now();
    var bytes = Number(t.bytesFetched) || 0;
    var prev = transferSamples[t.id];
    if (!prev) {
      transferSamples[t.id] = { bytes: bytes, at: now, bps: 0 };
      return 0;
    }
    var dt = (now - prev.at) / 1000;
    if (dt >= 1 && bytes >= prev.bytes) {
      var inst = (bytes - prev.bytes) / dt;
      // Smooth the reading so speed/ETA does not jump wildly between polls.
      prev.bps = prev.bps > 0 ? (prev.bps * 0.6 + inst * 0.4) : inst;
      prev.bytes = bytes;
      prev.at = now;
    }
    return prev.bps || 0;
  }

  function paintTransferRow(refs, t, pending) {
    var pct = pending ? null : transferProgress(t);
    if (pct == null) {
      refs.bar.style.width = '0%';
      refs.meter.classList.add('indeterminate');
      refs.meter.setAttribute('aria-valuenow', '0');
    } else {
      refs.meter.classList.remove('indeterminate');
      refs.bar.style.width = (pct * 100).toFixed(1) + '%';
      refs.meter.setAttribute('aria-valuenow', String(Math.round(pct * 100)));
    }
    if (pending) {
      refs.metaLeft.textContent = 'Contacting the vault…';
      refs.metaRight.textContent = '';
      return;
    }
    refs.metaLeft.textContent = '';
    refs.metaLeft.classList.remove('bad');
    refs.metaRight.textContent = '';
    if (t.state === 'failed') {
      refs.metaLeft.textContent = describeError(new ApiError(0, t.errorCode, t.errorMessage, true), 'transfer');
      refs.metaLeft.classList.add('bad');
      refs.metaRight.textContent = '';
    } else if (t.state === 'cancelled') {
      refs.metaLeft.textContent = 'Cancelled before it finished.';
      refs.metaRight.textContent = '';
    } else if (t.state === 'done') {
      refs.metaLeft.textContent = formatBytes(t.bytesFetched) + ' saved';
      refs.metaRight.textContent = '';
    } else {
      var total = t.totalBytes != null && t.totalBytes > 0 ? t.totalBytes : null;
      var bps = updateSpeedSample(t);
      var speedPart = bps > 0 ? formatBytes(bps) + '/s' : '';
      var etaPart = (total != null && bps > 0 && total > t.bytesFetched)
        ? formatEta((total - t.bytesFetched) / bps)
        : '';
      var fileNote = (t.errorMessage && /^File \d+ of \d+/.test(t.errorMessage)) ? t.errorMessage : '';
      var sizeText = '';
      if (total != null && t.bytesFetched >= total && (t.state === 'uploading' || t.state === 'finalizing')) {
        sizeText = formatBytes(total) + ' downloaded · Finishing upload to storage…';
        refs.metaRight.textContent = '100%';
      } else if (total != null) {
        sizeText = formatBytes(t.bytesFetched) + ' of ' + formatBytes(total);
        refs.metaRight.textContent = [Math.round(pct * 100) + '%', speedPart, etaPart].filter(Boolean).join(' · ');
      } else if (t.bytesFetched > 0) {
        sizeText = formatBytes(t.bytesFetched) + ' downloaded';
        refs.metaRight.textContent = speedPart;
      } else if (t.state === 'queued') {
        sizeText = 'Waiting in queue…';
        refs.metaRight.textContent = '';
      } else {
        sizeText = 'Finding peers & starting…';
        refs.metaRight.textContent = '';
      }
      refs.metaLeft.textContent = fileNote ? (fileNote + ' — ' + sizeText) : sizeText;
    }
  }

  function renderTransfers() {
    var section = $('transfersSection');
    var list = $('transferList');
    if (!section || !list) return;

    var rows = [];
    Object.keys(pendingTransfers).forEach(function (key) {
      rows.push({ t: pendingTransfers[key], pending: true, key: key });
    });
    var dismissed = readDismissed();
    state.transfers.forEach(function (t) {
      // Terminal transfers that are done or cancelled do not stay on screen
      // (including worker-aborted cancellations recorded as failed/cancelled).
      if (t.state === 'cancelled' || t.errorCode === 'cancelled' || t.cancelRequested) return;
      if (!isActiveTransfer(t) && t.state !== 'failed') return;
      if (t.state === 'failed' && dismissed.indexOf(t.id) >= 0) return;
      rows.push({ t: t, pending: false, key: t.id });
    });

    if (!rows.length) {
      section.hidden = true;
      list.replaceChildren();
      transferRows = {};
      return;
    }
    section.hidden = false;

    var active = rows.filter(function (r) { return r.pending || isActiveTransfer(r.t); }).length;
    $('transfersSummary').textContent = active
      ? active + ' ' + plural(active, 'transfer') + ' running. You can keep using the page while files arrive.'
      : 'Nothing is running right now. Failed transfers stay here so you can see what happened.';

    var seen = {};
    rows.forEach(function (entry) {
      seen[entry.key] = true;
      var refs = transferRows[entry.key];
      if (!refs) {
        refs = createTransferRow(entry.t, entry.pending);
        transferRows[entry.key] = refs;
      }
      refs.row.dataset.state = entry.pending ? 'queued' : entry.t.state;
      refs.nameEl.textContent = transferLabel(entry.t);
      refs.nameEl.title = transferLabel(entry.t);
      refs.stateEl.textContent = entry.pending ? 'Starting' : transferStateLabel(entry.t);
      if (!entry.pending && refs.cancelBtn) {
        refs.cancelBtn.hidden = !isActiveTransfer(entry.t);
      }
      if (!entry.pending && refs.retryBtn) {
        refs.retryBtn.hidden = entry.t.state !== 'failed';
      }
      if (!entry.pending && refs.dismissBtn) {
        refs.dismissBtn.hidden = entry.t.state !== 'failed';
      }
      paintTransferRow(refs, entry.t, entry.pending);
    });
    Object.keys(transferRows).forEach(function (key) {
      if (!seen[key]) delete transferRows[key];
    });

    // Append/order rows without rebuilding nodes that are already mounted.
    rows.forEach(function (entry, index) {
      var refs = transferRows[entry.key];
      if (!refs) return;
      var current = list.children[index];
      if (current !== refs.row) list.insertBefore(refs.row, current || null);
    });
    while (list.children.length > rows.length) list.removeChild(list.lastElementChild);
  }

  function loadTransfers(silent) {
    return api('/api/vault/transfers').then(function (data) {
      var rows = data && (data.transfers || data.items);
      if (!Array.isArray(rows)) rows = [];
      var next = rows.map(normaliseTransfer);
      var hadActive = state.transfers.some(isActiveTransfer);
      var prevFileNotes = {};
      state.transfers.forEach(function (t) {
        if (t.errorMessage && /^File \d+ of \d+/.test(t.errorMessage)) prevFileNotes[t.id] = t.errorMessage;
      });
      state.transfers = next;
      hideError('transfersError');
      renderTransfers();

      var hasActive = next.some(isActiveTransfer);
      var fileAdvanced = next.some(function (t) {
        return t.errorMessage && /^File \d+ of \d+/.test(t.errorMessage) && prevFileNotes[t.id] && prevFileNotes[t.id] !== t.errorMessage;
      });
      if ((hadActive && !hasActive) || fileAdvanced) {
        // Something finished (or the next file in a pack started) — update the library.
        refreshLibrarySilently();
        loadUsage(true);
      }
      return next;
    }).catch(function (err) {
      if (!silent) showError('transfersError', 'transfersErrorText', describeError(err, 'transfers'));
      return null;
    });
  }

  function cancelTransfer(t, button) {
    if (!t || !t.id) return;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.textContent = 'Cancelling…';
    api('/api/vault/transfers/' + encodeURIComponent(t.id), { method: 'DELETE' }).then(function () {
      // Remove immediately from the UI so cancelled transfers never linger.
      state.transfers = state.transfers.filter(function (x) { return x.id !== t.id; });
      renderTransfers();
      announce('Transfer cancelled.', 'neutral');
      schedulePoll(0);
    }).catch(function (err) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.textContent = 'Cancel';
      if (err && err.status === 409) {
        announce('That transfer already finished. Refreshing list.', 'neutral');
        schedulePoll(0);
      } else {
        announce(describeError(err, 'transfer'), 'bad');
      }
    });
  }

  function submitTransfer(event) {
    event.preventDefault();
    if (state.formBusy) return;
    var urlInput = $('urlInput');
    var nameInput = $('nameInput');
    var rawLines = urlInput.value.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    var seen = {};
    var uniqueUrls = rawLines.filter(function (u) {
      if (seen[u]) return false;
      seen[u] = true;
      return true;
    });
    var url = uniqueUrls[0] || '';
    var name = nameInput.value.trim();

    $('formRetry').hidden = true;
    state.formErrorRetry = null;
    if (!uniqueUrls.length) {
      showFormError('Enter the link of the file you want to add.', null);
      urlInput.focus();
      return;
    }

    function isValidVaultLink(candidate) {
      if (/^magnet:\?/i.test(candidate)) {
        return /[?&]xt=urn(:|%3a)bt(ih|mh)(:|%3a)/i.test(candidate)
          || /[?&]xt=urn(:|%3a)btih(:|%3a)/i.test(decodeURIComponent(candidate));
      }
      try {
        var p = new URL(candidate);
        return p.protocol === 'http:' || p.protocol === 'https:';
      } catch (e) {
        return false;
      }
    }

    // Batch mode: queue each unique valid link independently without failing the whole batch.
    if (uniqueUrls.length > 1) {
      state.formBusy = true;
      var bBtn = $('transferSubmit');
      bBtn.disabled = true;
      bBtn.setAttribute('aria-busy', 'true');
      $('transferSubmitLabel').textContent = 'Adding ' + uniqueUrls.length + '…';
      $('addStatus').textContent = '';

      var queued = 0;
      var duplicates = 0;
      var failed = 0;
      var batchSkipped = rawLines.length - uniqueUrls.length;
      (async function () {
        for (var i = 0; i < uniqueUrls.length; i++) {
          var itemUrl = uniqueUrls[i];
          if (!isValidVaultLink(itemUrl)) { failed += 1; continue; }
          try {
            var res = await api('/api/vault/transfers', {
              method: 'POST',
              body: { url: itemUrl },
            });
            if (res && res.duplicate) duplicates += 1;
            else queued += 1;
          } catch (e) {
            failed += 1;
          }
        }
        state.formBusy = false;
        bBtn.disabled = false;
        bBtn.removeAttribute('aria-busy');
        $('transferSubmitLabel').textContent = 'Add to vault';
        if (queued > 0) urlInput.value = '';
        var parts = [];
        if (queued) parts.push(queued + ' queued');
        if (duplicates + batchSkipped) parts.push((duplicates + batchSkipped) + ' duplicate');
        if (failed) parts.push(failed + ' failed');
        var summary = parts.join(' · ') || 'Nothing queued';
        $('addStatus').textContent = summary + '.';
        announce(summary, failed && !queued ? 'bad' : 'good');
        refreshAll();
      })();
      return;
    }

    if (/^magnet:\?/i.test(url)) {
      if (!isValidVaultLink(url)) {
        showFormError('That magnet link is missing a torrent hash (xt=urn:btih:…).', null);
        urlInput.focus();
        return;
      }
    } else if (!isValidVaultLink(url)) {
      showFormError('Enter a full http or https link, or a magnet link.', null);
      urlInput.focus();
      return;
    }

    state.formBusy = true;
    var submitBtn = $('transferSubmit');
    submitBtn.disabled = true;
    submitBtn.setAttribute('aria-busy', 'true');
    $('transferSubmitLabel').textContent = 'Adding…';
    $('addStatus').textContent = '';

    var tempKey = 'pending-' + (pendingSeq += 1);
    var temp = {
      id: tempKey, state: 'queued', requestedName: name || null, sourceUrl: url,
      maxBytes: null, bytesFetched: 0
    };
    pendingTransfers[tempKey] = temp;
    renderTransfers();
    $('transfersSection').scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });

    api('/api/vault/transfers', { method: 'POST', body: name ? { url: url, name: name } : { url: url } }).then(function (data) {
      delete pendingTransfers[tempKey];
      var transfer = data && data.transfer ? data.transfer : data;
      if (transfer && typeof transfer === 'object' && (transfer.id || transfer.state)) {
        var norm = normaliseTransfer(transfer);
        if (norm.id) {
          state.transfers = state.transfers.filter(function (x) { return x.id !== norm.id; });
          state.transfers.unshift(norm);
        }
      }
      renderTransfers();
      urlInput.value = '';
      nameInput.value = '';
      $('addStatus').textContent = 'Added. The transfer is running in the background.';
      schedulePoll(0);
    }).catch(function (err) {
      delete pendingTransfers[tempKey];
      renderTransfers();
      if (err && err.status === 409) {
        // Duplicate live URL — the server already has it; show the current state.
        $('addStatus').textContent = 'That link is already queued or downloading.';
        schedulePoll(0);
      } else {
        var message = describeError(err, 'form');
        showFormError(message, function () {
          hideError('formError');
          submitTransfer({ preventDefault: function () {}, retry: true, rawUrl: url, rawName: name });
        }, err && (err.status === 401 || err.code === 'auth_required'));
        $('formErrorText').focus();
      }
    }).then(function () {
      state.formBusy = false;
      submitBtn.disabled = false;
      submitBtn.removeAttribute('aria-busy');
      $('transferSubmitLabel').textContent = 'Add to vault';
    });
  }

  function showFormError(message, retry, auth) {
    showError('formError', 'formErrorText', message);
    var btn = $('formRetry');
    if (auth) {
      btn.hidden = true;
    } else if (typeof retry === 'function') {
      btn.hidden = false;
      btn.onclick = retry;
    } else {
      btn.hidden = true;
    }
  }

  /* ------------------------------------------------------------------ *
   *  Items (library and trash)
   * ------------------------------------------------------------------ */

  function normaliseItem(raw) {
    var it = raw || {};
    var files = Array.isArray(it.files) ? it.files.map(function (f) {
      f = f || {};
      var nm = f.name || f.filename || f.file_name || '';
      return {
        name: nm,
        originalName: f.originalName || f.original_name || null,
        size: num(f.size, f.bytes, f.byte_size),
        mime: f.mime || f.mime_type || f.content_type || '',
        state: f.state || f.status || null,
        status: f.status || f.state || null,
        visibility: f.visibility || null,
        albumShared: Boolean(f.albumShared || f.album_shared || f.visibility === 'album'),
        raw: f
      };
    }) : [];
    var title = it.title || it.name || it.display_name || null;
    if (!title && files.length && files[0].name) title = files[0].name;
    return {
      id: it.id || it.item_id || null,
      title: title || 'Untitled file',
      sourceKind: it.sourceKind || it.source_kind || null,
      sourceUrl: it.sourceUrl || it.source_url || null,
      status: String(it.status || it.state || 'ready').toLowerCase(),
      totalBytes: num(it.totalBytes, it.total_bytes, it.size, files.length ? files[0].size : null),
      createdAt: it.createdAt || it.created_at || null,
      updatedAt: it.updatedAt || it.updated_at || null,
      deletedAt: it.deletedAt || it.deleted_at || null,
      takedownReason: it.takedownReason || it.takedown_reason || it.takedownMessage || it.takedown_message || null,
      files: files,
      raw: it
    };
  }

  function mediaKindOf(item, file) {
    var mime = String((file && file.mime) || '').toLowerCase();
    if (mime.indexOf('video/') === 0) return 'video';
    if (mime.indexOf('audio/') === 0) return 'audio';
    if (mime.indexOf('image/') === 0) return 'image';
    var name = String((file && (file.originalName || file.name)) || item.title || '');
    var ext = name.indexOf('.') !== -1 ? name.split('.').pop().toLowerCase() : '';
    return MEDIA_EXT[ext] || null;
  }

  /* ------------------------------------------------------------------ *
   *  Album-style Pack Library View (search, filter, lazy image thumbs)
   * ------------------------------------------------------------------ */

  var packView = {
    item: null,
    filter: 'all',
    query: '',
    sort: 'name',
    limit: 60,
    filtered: [],
    observer: null,
    thumbQueue: [],
    thumbInflight: 0,
    thumbCache: {},
  };

  function pumpPackThumbs() {
    while (packView.thumbInflight < 4 && packView.thumbQueue.length) {
      var task = packView.thumbQueue.shift();
      if (!task.el.isConnected) continue;
      packView.thumbInflight += 1;
      (function (t) {
        var cached = packView.thumbCache[t.fileName];
        var promise = (cached && cached.expiresAt > Date.now() + 15000)
          ? Promise.resolve(cached)
          : mintTicket(t.fileName, 'stream').then(function (tk) {
            packView.thumbCache[t.fileName] = tk;
            return tk;
          });
        promise.then(function (tk) {
          if (!t.el.isConnected || !tk || !tk.url) return;
          if (t.el.tagName === 'VIDEO') {
            t.el.src = tk.url + '#t=1';
          } else {
            t.el.src = tk.url;
          }
        }).catch(function () { /* keep placeholder */ }).finally(function () {
          packView.thumbInflight = Math.max(0, packView.thumbInflight - 1);
          pumpPackThumbs();
        });
      })(task);
    }
  }

  function fileDisplayName(file) {
    return (file && ((file.raw && file.raw.original_name) || file.originalName || file.name)) || 'file';
  }

  function renderPackGrid() {
    var item = packView.item;
    var grid = $('packGrid');
    var empty = $('packEmpty');
    var moreWrap = $('packMoreWrap');
    var moreBtn = $('packMoreBtn');
    if (!item || !grid) return;

    var q = String(packView.query || '').trim().toLowerCase();
    var list = (item.files || []).filter(function (f) {
      var kind = mediaKindOf(item, f) || 'other';
      if (packView.filter !== 'all' && kind !== packView.filter) return false;
      if (q && fileDisplayName(f).toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
    list.sort(function (a, b) {
      if (packView.sort === 'size_desc') return (Number(b.size) || 0) - (Number(a.size) || 0);
      if (packView.sort === 'size_asc') return (Number(a.size) || 0) - (Number(b.size) || 0);
      return fileDisplayName(a).localeCompare(fileDisplayName(b));
    });
    packView.filtered = list;

    if (packView.observer) { try { packView.observer.disconnect(); } catch (e) {} }
    packView.thumbQueue = [];
    grid.replaceChildren();

    var shown = list.slice(0, packView.limit);
    if ('IntersectionObserver' in window) {
      packView.observer = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          var node = entry.target;
          packView.observer.unobserve(node);
          var fname = node.dataset.thumbFile;
          if (fname) {
            packView.thumbQueue.push({ el: node, fileName: fname });
            pumpPackThumbs();
          }
        });
      }, { rootMargin: '200px' });
    }

    var processingCount = 0;
    (item.files || []).forEach(function (f) {
      var st = String((f && (f.previewStatus || (f.raw && f.raw.preview_status))) || '').toLowerCase();
      if (st === 'pending' || st === 'running' || st === 'processing') processingCount += 1;
    });
    if (processingCount > 0) {
      var procNote = el('div', { class: 'pack-processing-banner', text: processingCount + (processingCount === 1 ? ' video is' : ' videos are') + ' currently processing for web playback…' });
      grid.appendChild(procNote);
    }

    shown.forEach(function (f) {
      var kind = mediaKindOf(item, f) || 'other';
      var title = fileDisplayName(f);
      var ext = fileExtension(title) || fileExtension(f.name) || kind.toUpperCase();
      var pStatus = String((f && (f.previewStatus || (f.raw && f.raw.preview_status))) || '').toLowerCase();
      var isProcessing = pStatus === 'pending' || pStatus === 'running' || pStatus === 'processing';
      var thumb = el('button', { type: 'button', class: 'pack-thumb', attrs: { 'aria-label': (kind === 'image' ? 'View ' : 'Play ') + title } });
      thumb.appendChild(el('span', { class: 'pack-thumb-badge', text: isProcessing ? 'PROCESSING' : ext }));

      var cached = packView.thumbCache[f.name];
      if (kind === 'image') {
        var img = document.createElement('img');
        img.alt = title;
        img.loading = 'lazy';
        img.decoding = 'async';
        img.dataset.thumbFile = f.name;
        if (cached && cached.expiresAt > Date.now() + 15000 && cached.url) {
          img.src = cached.url;
        } else if (packView.observer) {
          packView.observer.observe(img);
        } else {
          packView.thumbQueue.push({ el: img, fileName: f.name });
          pumpPackThumbs();
        }
        thumb.appendChild(img);
      } else if (kind === 'video') {
        var vid = document.createElement('video');
        vid.muted = true;
        vid.playsInline = true;
        vid.preload = 'metadata';
        vid.dataset.thumbFile = f.name;
        vid.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;pointer-events:none;';
        if (cached && cached.expiresAt > Date.now() + 15000 && cached.url) {
          vid.src = cached.url + '#t=1';
        } else if (packView.observer) {
          packView.observer.observe(vid);
        } else {
          packView.thumbQueue.push({ el: vid, fileName: f.name });
          pumpPackThumbs();
        }
        thumb.appendChild(vid);
        var overlay = el('span', { class: 'pack-play-icon' }, [svgIcon('play')]);
        overlay.style.cssText = 'position:absolute;inset:0;margin:auto;';
        thumb.appendChild(overlay);
      } else {
        thumb.appendChild(el('span', { class: 'pack-play-icon' }, [svgIcon('download')]));
      }
      thumb.addEventListener('click', function () {
        if (kind === 'video' || kind === 'audio' || kind === 'image') openPlayer(item, f);
        else downloadItem(item, f, thumb);
      });

      var acts = el('div', { class: 'pack-card-actions' });
      if (kind === 'video' || kind === 'audio' || kind === 'image') {
        var openBtn = el('button', { type: 'button', class: 'btn ghost small', text: kind === 'image' ? 'View' : 'Play' });
        openBtn.addEventListener('click', function () { openPlayer(item, f); });
        acts.appendChild(openBtn);
      }
      var dlBtn = el('button', { type: 'button', class: 'btn ghost small', text: 'Save' });
      dlBtn.addEventListener('click', function () { downloadItem(item, f, dlBtn); });
      acts.appendChild(dlBtn);

      grid.appendChild(el('article', { class: 'pack-card' }, [
        thumb,
        el('div', { class: 'pack-card-body' }, [
          el('div', { class: 'pack-card-name', text: title, attrs: { title: title } }),
          el('div', { class: 'pack-card-meta', text: (formatBytes(f.size) || '—') + (isProcessing ? ' · Processing…' : '') + (f.albumShared ? ' · In album' : '') }),
          acts,
        ]),
      ]));
    });

    if (empty) empty.hidden = list.length > 0;
    if (moreWrap && moreBtn) {
      var remaining = list.length - shown.length;
      moreWrap.hidden = remaining <= 0;
      moreBtn.textContent = 'Show more (' + remaining + ' remaining)';
    }
  }

  function openPackView(item) {
    var sec = $('packViewSection');
    if (!sec) return;
    packView.item = item;
    packView.filter = 'all';
    packView.query = '';
    packView.sort = 'name';
    packView.limit = 60;
    var sIn = $('packSearchInput');
    if (sIn) sIn.value = '';
    var sSel = $('packSortSelect');
    if (sSel) sSel.value = 'name';
    document.querySelectorAll('[data-pack-filter]').forEach(function (b) {
      b.setAttribute('aria-selected', String(b.dataset.packFilter === 'all'));
    });
    $('packViewTitle').textContent = item.title;
    var vCount = 0, iCount = 0;
    (item.files || []).forEach(function (f) {
      var k = mediaKindOf(item, f);
      if (k === 'video') vCount += 1;
      else if (k === 'image') iCount += 1;
    });
    var meta = [(item.files || []).length + ' files'];
    if (vCount) meta.push(vCount + ' videos');
    if (iCount) meta.push(iCount + ' images');
    if (item.totalBytes != null) meta.push(formatBytes(item.totalBytes));
    $('packViewMeta').textContent = meta.join(' · ');

    document.querySelectorAll('.vault-panel > section.library-card').forEach(function (s) {
      if (s === sec) s.hidden = false;
      else s.hidden = true;
    });
    renderPackGrid();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function closePackView() {
    packView.item = null;
    if (packView.observer) { try { packView.observer.disconnect(); } catch (e) {} }
    var sec = $('packViewSection');
    if (sec) sec.hidden = true;
    document.querySelectorAll('.vault-panel > section.library-card').forEach(function (s) {
      if (s !== sec && s.id !== 'transfersSection') s.hidden = false;
    });
    renderTransfers();
  }

  function stepPlayerFile(delta) {
    if (!player.open || !player.item || !player.file) return;
    var sourceList = (packView.item && packView.item.id === player.item.id && packView.filtered.length)
      ? packView.filtered
      : (player.item.files || []);
    var playable = sourceList.filter(function (f) { return Boolean(mediaKindOf(player.item, f)); });
    if (playable.length < 2) return;
    var idx = playable.findIndex(function (f) { return f.name === player.file.name; });
    if (idx < 0) return;
    var next = playable[(idx + delta + playable.length) % playable.length];
    if (next) openPlayer(player.item, next);
  }

  var STATUS_LABEL = {
    queued: 'Queued', fetching: 'Downloading', ready: 'Ready', partial: 'Partial',
    failed: 'Failed', cancelled: 'Cancelled', takedown: 'Removed'
  };

  function statusLabel(status) {
    if (status === 'takedown') return 'Unavailable';
    return STATUS_LABEL[status] || String(status || '').replace(/_/g, ' ');
  }

  function fileExtension(name) {
    var base = String(name || '').split('/').pop();
    var idx = base.lastIndexOf('.');
    if (idx <= 0 || idx === base.length - 1) return '';
    return base.slice(idx + 1).slice(0, 4).toUpperCase();
  }

  var activeAlbumPicker = null;

  function pickAlbumDialog(albums, opts) {
    var options = opts || {};
    var dialog = $('albumPickerDialog');
    if (!dialog) return Promise.resolve(null);
    if (activeAlbumPicker) { try { activeAlbumPicker(); } catch (e) { /* noop */ } }
    var titleEl = $('albumPickerTitle');
    var subEl = $('albumPickerSub');
    var warnEl = $('albumPickerWarn');
    var errorEl = $('albumPickerError');
    var filesSection = $('albumPickerFilesSection');
    var selSummaryEl = $('albumPickerSelSummary');
    var filtersWrap = $('albumPickerFilters');
    var fileSearchEl = $('albumPickerFileSearch');
    var selectShownBtn = $('albumPickerSelectShown');
    var clearSelBtn = $('albumPickerClearSel');
    var filesListEl = $('albumPickerFilesList');
    var filesEmptyEl = $('albumPickerFilesEmpty');
    var albumStepLabel = $('albumPickerAlbumStepLabel');
    var newToggle = $('albumPickerNewToggle');
    var newForm = $('albumPickerNewForm');
    var newTitleEl = $('albumPickerNewTitle');
    var newDescEl = $('albumPickerNewDesc');
    var searchEl = $('albumPickerSearch');
    var listEl = $('albumPickerList');
    var emptyEl = $('albumPickerEmpty');
    var closeBtn = $('albumPickerClose');
    var cancelBtn = $('albumPickerCancel');
    var confirmBtn = $('albumPickerConfirm');

    var packFiles = Array.isArray(options.files) ? options.files.filter(function (f) { return f && f.name; }) : [];
    var showFiles = packFiles.length > 1;
    var albumList = Array.isArray(albums) ? albums.slice() : [];
    dialog.classList.toggle('is-single', !showFiles);
    if (filesSection) filesSection.hidden = !showFiles;
    if (albumStepLabel) albumStepLabel.textContent = showFiles ? '2. Choose album' : 'Choose album';
    if (titleEl) titleEl.textContent = options.title || 'Add to album';
    if (subEl) subEl.textContent = options.sub || '';
    if (warnEl) {
      warnEl.textContent = options.warn || '';
      warnEl.hidden = !options.warn;
    }
    if (errorEl) { errorEl.textContent = ''; errorEl.hidden = true; }
    if (searchEl) searchEl.value = '';
    if (fileSearchEl) fileSearchEl.value = '';
    if (newTitleEl) newTitleEl.value = '';
    if (newDescEl) newDescEl.value = '';

    function kindOf(f) {
      var k = mediaKindOf(options.item || null, f);
      return (k === 'video' || k === 'image') ? k : 'other';
    }

    var counts = { all: packFiles.length, video: 0, image: 0, other: 0 };
    packFiles.forEach(function (f) { counts[kindOf(f)] += 1; });
    if (filtersWrap) {
      filtersWrap.querySelectorAll('[data-ap-filter]').forEach(function (chip) {
        var key = chip.getAttribute('data-ap-filter');
        var label = key === 'all' ? 'All' : key === 'video' ? 'Videos' : key === 'image' ? 'Images' : 'Other';
        chip.textContent = label + ' (' + (counts[key] || 0) + ')';
        chip.classList.toggle('is-active', key === 'all');
        chip.hidden = key !== 'all' && !counts[key];
      });
    }

    var selectedFiles = new Set(packFiles.map(function (f) { return f.name; }));
    var selectedAlbum = null;
    var activeFilter = 'all';
    var newAlbumMode = albumList.length === 0;
    var albumKnownNames = null;
    var albumMembershipLoading = false;
    var albumMembershipSeq = 0;
    var submitting = false;

    return new Promise(function (resolve) {
      var done = false;
      var filteredAlbums = albumList.slice();
      var visibleFiles = packFiles.slice();

      function showError(err) {
        if (!errorEl) return;
        var msg = (err && err.message) ? err.message : describeError(err, 'generic');
        errorEl.textContent = msg || 'Could not add those files to the album.';
        errorEl.hidden = false;
      }
      function clearError() {
        if (!errorEl) return;
        errorEl.textContent = '';
        errorEl.hidden = true;
      }

      function syncNewForm() {
        if (newForm) newForm.hidden = !newAlbumMode;
        if (newToggle) {
          newToggle.hidden = albumList.length === 0;
          newToggle.textContent = newAlbumMode ? 'Use existing album' : '+ New album';
          newToggle.setAttribute('aria-expanded', String(newAlbumMode));
        }
      }

      function addableNames() {
        var selected = Array.from(selectedFiles);
        if (newAlbumMode) return selected;
        if (!selectedAlbum) return selected;
        if (!albumKnownNames) return selected;
        return selected.filter(function (name) { return !albumKnownNames.has(name); });
      }

      function syncSummary() {
        var bytes = 0;
        packFiles.forEach(function (f) {
          if (selectedFiles.has(f.name)) bytes += Number(f.size) || 0;
        });
        var addable = addableNames();
        var existingAlbum = !newAlbumMode && selectedAlbum;
        if (selSummaryEl) {
          var text = selectedFiles.size + ' of ' + packFiles.length + ' selected' + (bytes > 0 ? ' · ' + formatBytes(bytes) : '');
          if (existingAlbum && albumKnownNames) text += ' · ' + addable.length + ' new';
          selSummaryEl.textContent = text;
        }
        var title = newTitleEl ? newTitleEl.value.trim() : '';
        var hasFiles = selectedFiles.size > 0;
        var canConfirm = false;
        var label = 'Add to album';
        if (submitting) {
          label = 'Adding…';
        } else if (showFiles && !hasFiles) {
          label = 'Select files';
        } else if (newAlbumMode) {
          if (!title) label = 'Name the album';
          else {
            canConfirm = hasFiles;
            label = 'Create album & add ' + selectedFiles.size + (selectedFiles.size === 1 ? ' file' : ' files');
          }
        } else if (!selectedAlbum) {
          label = 'Select an album';
        } else if (albumMembershipLoading) {
          label = 'Checking album…';
        } else if (addable.length === 0) {
          label = 'Already in album';
        } else {
          canConfirm = true;
          label = 'Add ' + addable.length + (addable.length === 1 ? ' file' : ' files') + ' to album';
        }
        if (confirmBtn) {
          confirmBtn.disabled = submitting || !canConfirm;
          confirmBtn.textContent = label;
          if (submitting) confirmBtn.setAttribute('aria-busy', 'true');
          else confirmBtn.removeAttribute('aria-busy');
        }
      }

      function renderFiles() {
        if (!showFiles || !filesListEl) return;
        var fq = String((fileSearchEl && fileSearchEl.value) || '').trim().toLowerCase();
        visibleFiles = packFiles.filter(function (f) {
          if (activeFilter !== 'all' && kindOf(f) !== activeFilter) return false;
          if (!fq) return true;
          var label = String(fileDisplayName(f) || f.name || '').toLowerCase();
          return label.indexOf(fq) !== -1;
        });
        filesListEl.replaceChildren();
        visibleFiles.forEach(function (f) {
          var k = kindOf(f);
          var checked = selectedFiles.has(f.name);
          var cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = checked;
          cb.setAttribute('aria-label', fileDisplayName(f) || f.name);
          var badges = [];
          if (!newAlbumMode && selectedAlbum && albumKnownNames && albumKnownNames.has(f.name)) {
            badges.push(el('span', { class: 'ap-state-badge is-in-album', text: 'In album' }));
          } else if (f.albumShared) {
            badges.push(el('span', { class: 'ap-state-badge is-shared', text: 'Shared' }));
          }
          var row = el('label', { class: 'album-picker-file-row' + (checked ? ' is-selected' : '') }, [
            cb,
            el('span', { class: 'ap-kind-badge is-' + k, text: k === 'video' ? 'VID' : k === 'image' ? 'IMG' : 'FILE' }),
            el('span', { class: 'ap-file-name', text: fileDisplayName(f) || f.name, attrs: { title: fileDisplayName(f) || f.name } }),
          ].concat(badges, [
            el('span', { class: 'ap-file-size', text: f.size != null ? formatBytes(f.size) : '' }),
          ]));
          cb.addEventListener('change', function () {
            if (cb.checked) selectedFiles.add(f.name);
            else selectedFiles.delete(f.name);
            row.classList.toggle('is-selected', cb.checked);
            clearError();
            syncSummary();
          });
          filesListEl.appendChild(el('li', {}, [row]));
        });
        if (filesEmptyEl) filesEmptyEl.hidden = visibleFiles.length > 0;
        syncSummary();
      }

      function loadAlbumMembership(short) {
        var seq = (albumMembershipSeq += 1);
        albumKnownNames = null;
        albumMembershipLoading = true;
        syncSummary();
        api('/api/vault/albums/' + encodeURIComponent(short) + '/files').then(function (data) {
          if (done || seq !== albumMembershipSeq) return;
          if (!selectedAlbum || selectedAlbum.short !== short) return;
          var names = data && Array.isArray(data.files) ? data.files : [];
          albumKnownNames = new Set(names);
          albumMembershipLoading = false;
          if (showFiles) renderFiles();
          syncSummary();
        }).catch(function () {
          if (done || seq !== albumMembershipSeq) return;
          if (!selectedAlbum || selectedAlbum.short !== short) return;
          albumKnownNames = new Set();
          albumMembershipLoading = false;
          if (showFiles) renderFiles();
          syncSummary();
        });
      }

      function selectAlbum(a) {
        selectedAlbum = a;
        newAlbumMode = false;
        syncNewForm();
        clearError();
        renderAlbums();
        if (showFiles) renderFiles();
        loadAlbumMembership(a.short);
      }

      function renderAlbums() {
        var q = String((searchEl && searchEl.value) || '').trim().toLowerCase();
        filteredAlbums = q ? albumList.filter(function (a) {
          return String(a.title || '').toLowerCase().indexOf(q) !== -1
            || String(a.short || '').toLowerCase().indexOf(q) !== -1;
        }) : albumList.slice();
        listEl.replaceChildren();
        filteredAlbums.forEach(function (a) {
          var count = Number(a.fileCount != null ? a.fileCount : (a.count != null ? a.count : (Array.isArray(a.files) ? a.files.length : 0)));
          var isSel = !newAlbumMode && selectedAlbum && selectedAlbum.short === a.short;
          var meta = (isSel ? '✓ ' : '') + (Number.isFinite(count) ? count + (count === 1 ? ' file · ' : ' files · ') : '') + a.short;
          var btn = el('button', { type: 'button', class: 'album-picker-option' + (isSel ? ' is-selected' : '') }, [
            el('span', { class: 'album-picker-name', text: a.title || a.short }),
            el('span', { class: 'album-picker-meta', text: meta }),
          ]);
          btn.addEventListener('click', function () { selectAlbum(a); });
          listEl.appendChild(el('li', { attrs: { role: 'option', 'aria-selected': String(Boolean(isSel)) } }, [btn]));
        });
        if (emptyEl) {
          emptyEl.hidden = filteredAlbums.length > 0;
          emptyEl.textContent = albumList.length === 0 ? 'No albums yet. Create one to get started.' : 'No albums match your search.';
        }
        syncSummary();
      }

      function setSubmitting(busy) {
        submitting = busy;
        [closeBtn, cancelBtn, searchEl, fileSearchEl, selectShownBtn, clearSelBtn, newToggle, newTitleEl, newDescEl].forEach(function (node) {
          if (node) node.disabled = busy;
        });
        if (listEl) listEl.querySelectorAll('button').forEach(function (b) { b.disabled = busy; });
        if (filesListEl) filesListEl.querySelectorAll('input').forEach(function (i) { i.disabled = busy; });
        syncSummary();
      }

      function finish(result) {
        if (done) return;
        done = true;
        activeAlbumPicker = null;
        closeBtn.removeEventListener('click', onCancel);
        cancelBtn.removeEventListener('click', onCancel);
        if (confirmBtn) confirmBtn.removeEventListener('click', onConfirm);
        dialog.removeEventListener('cancel', onDialogCancel);
        dialog.removeEventListener('click', onBackdrop);
        if (searchEl) searchEl.removeEventListener('input', onAlbumInput);
        if (searchEl) searchEl.removeEventListener('keydown', onAlbumKey);
        if (fileSearchEl) fileSearchEl.removeEventListener('input', onFileInput);
        if (filtersWrap) filtersWrap.removeEventListener('click', onFilterClick);
        if (selectShownBtn) selectShownBtn.removeEventListener('click', onSelectShown);
        if (clearSelBtn) clearSelBtn.removeEventListener('click', onClearSel);
        if (newToggle) newToggle.removeEventListener('click', onNewToggle);
        if (newTitleEl) newTitleEl.removeEventListener('input', onNewInput);
        if (newDescEl) newDescEl.removeEventListener('input', onNewInput);
        if (dialog.open) dialog.close();
        resolve(result || null);
      }

      async function onConfirm() {
        if (submitting) return;
        if (showFiles && !selectedFiles.size) { syncSummary(); return; }
        var choice;
        if (newAlbumMode) {
          var title = newTitleEl ? newTitleEl.value.trim() : '';
          if (!title) { syncSummary(); if (newTitleEl) newTitleEl.focus(); return; }
          choice = {
            newAlbum: { title: title, description: newDescEl ? newDescEl.value.trim() : '' },
            fileNames: Array.from(selectedFiles),
          };
        } else {
          if (!selectedAlbum) { syncSummary(); return; }
          if (!albumMembershipLoading && addableNames().length === 0) { syncSummary(); return; }
          choice = { album: selectedAlbum, fileNames: Array.from(selectedFiles) };
        }
        clearError();
        if (typeof options.submit === 'function') {
          setSubmitting(true);
          try {
            var res = await options.submit(choice);
            finish(res || choice);
          } catch (err) {
            setSubmitting(false);
            showError(err);
          }
          return;
        }
        finish(choice);
      }

      function onAlbumInput() { clearError(); renderAlbums(); }
      function onFileInput() { renderFiles(); }
      function onFilterClick(e) {
        var chip = e.target.closest('[data-ap-filter]');
        if (!chip) return;
        activeFilter = chip.getAttribute('data-ap-filter') || 'all';
        filtersWrap.querySelectorAll('[data-ap-filter]').forEach(function (c) {
          c.classList.toggle('is-active', c === chip);
        });
        renderFiles();
      }
      function onSelectShown() {
        visibleFiles.forEach(function (f) { selectedFiles.add(f.name); });
        clearError();
        renderFiles();
      }
      function onClearSel() {
        selectedFiles.clear();
        clearError();
        renderFiles();
      }
      function onNewToggle() {
        newAlbumMode = !newAlbumMode;
        if (newAlbumMode) {
          selectedAlbum = null;
          albumMembershipSeq += 1;
          albumMembershipLoading = false;
          albumKnownNames = null;
          if (newTitleEl) newTitleEl.value = '';
          if (newDescEl) newDescEl.value = '';
        }
        clearError();
        syncNewForm();
        renderAlbums();
        if (showFiles) renderFiles();
        syncSummary();
        try { if (newAlbumMode && newTitleEl) newTitleEl.focus(); else if (searchEl) searchEl.focus(); } catch (e) { /* noop */ }
      }
      function onNewInput() { clearError(); syncSummary(); }
      function onAlbumKey(e) {
        if (e.key === 'Enter' && filteredAlbums.length) {
          e.preventDefault();
          selectAlbum(filteredAlbums[0]);
        }
      }
      function onCancel() {
        if (submitting) return;
        finish(null);
      }
      function onDialogCancel(e) {
        if (e && e.preventDefault) e.preventDefault();
        if (submitting) return;
        finish(null);
      }
      function onBackdrop(e) {
        if (submitting) return;
        if (e.target === dialog) finish(null);
      }

      activeAlbumPicker = function () { finish(null); };
      syncNewForm();
      if (showFiles) renderFiles();
      renderAlbums();
      closeBtn.addEventListener('click', onCancel);
      cancelBtn.addEventListener('click', onCancel);
      if (confirmBtn) confirmBtn.addEventListener('click', onConfirm);
      dialog.addEventListener('cancel', onDialogCancel);
      dialog.addEventListener('click', onBackdrop);
      if (searchEl) {
        searchEl.addEventListener('input', onAlbumInput);
        searchEl.addEventListener('keydown', onAlbumKey);
      }
      if (fileSearchEl) fileSearchEl.addEventListener('input', onFileInput);
      if (filtersWrap) filtersWrap.addEventListener('click', onFilterClick);
      if (selectShownBtn) selectShownBtn.addEventListener('click', onSelectShown);
      if (clearSelBtn) clearSelBtn.addEventListener('click', onClearSel);
      if (newToggle) newToggle.addEventListener('click', onNewToggle);
      if (newTitleEl) newTitleEl.addEventListener('input', onNewInput);
      if (newDescEl) newDescEl.addEventListener('input', onNewInput);
      if (!dialog.open) dialog.showModal();
      setTimeout(function () {
        try {
          if (newAlbumMode && newTitleEl) newTitleEl.focus();
          else (showFiles && fileSearchEl ? fileSearchEl : searchEl).focus();
        } catch (e) { /* noop */ }
      }, 10);
    });
  }

  function loadOwnedAlbums() {
    return api('/api/vault/albums').then(function (data) {
      return data && Array.isArray(data.albums) ? data.albums : [];
    });
  }

  function openAlbumPickerForItem(item, triggerBtn) {
    if (!item || !item.files || !item.files.length) return Promise.resolve(null);
    if (triggerBtn) { triggerBtn.disabled = true; triggerBtn.setAttribute('aria-busy', 'true'); }
    var done = function () {
      if (triggerBtn) { triggerBtn.disabled = false; triggerBtn.removeAttribute('aria-busy'); }
    };
    return loadOwnedAlbums().then(function (albums) {
      if (triggerBtn) { triggerBtn.disabled = false; triggerBtn.removeAttribute('aria-busy'); }
      var hasMulti = item.files.length > 1;
      return pickAlbumDialog(albums, {
        title: 'Add to album',
        sub: item.title + (hasMulti ? ' · ' + item.files.length + ' files' : ''),
        item: item,
        files: item.files,
        warn: 'Selected files stay in your Vault library and become viewable by anyone with the album link.',
        submit: async function (choice) {
          var payload = {};
          if (choice.album) payload.albumShort = choice.album.short;
          else if (choice.newAlbum) payload.newAlbum = choice.newAlbum;
          else throw new ApiError(400, 'invalid_album', 'Choose an album for these files.');
          if (Array.isArray(choice.fileNames) && choice.fileNames.length) payload.fileNames = choice.fileNames;
          var res = await api('/api/vault/items/' + encodeURIComponent(item.id) + '/publish', {
            method: 'POST',
            body: payload,
          });
          var albumTitle = (res && res.albumTitle) || (choice.album && choice.album.title) || (choice.newAlbum && choice.newAlbum.title) || 'album';
          var added = res && Array.isArray(res.added) ? res.added.length : 0;
          var already = res && Array.isArray(res.alreadyInAlbum) ? res.alreadyInAlbum.length : 0;
          var parts = [];
          if (added) parts.push('Added ' + added + (added === 1 ? ' file' : ' files') + ' to “' + albumTitle + '”');
          if (already) parts.push(already + (already === 1 ? ' file was' : ' files were') + ' already in that album');
          if (!parts.length) parts.push('Album updated');
          announce(parts.join(' · ') + '.', 'good');
          refreshAll();
          return res;
        },
      });
    }).catch(function (err) {
      done();
      announce((err && err.message) || describeError(err, 'generic'), 'bad');
      return null;
    });
  }

  function createItemRow(item) {
    var hasMulti = item.files && item.files.length > 1;
    var file = item.files && item.files.length ? item.files[0] : null;
    var ext = hasMulti ? 'PACK' : (fileExtension(file && file.name) || fileExtension(item.title) || 'FILE');
    var isTrash = state.tab === 'trash';
    var kind = mediaKindOf(item, file);

    var tile = el('div', { class: 'type-tile', attrs: { 'aria-hidden': 'true' } }, [ext]);
    var name = el('h3', { class: 'item-name', text: item.title, attrs: { title: item.title } });

    var metaParts = [];
    if (hasMulti) metaParts.push(item.files.length + ' files');
    if (item.totalBytes != null) metaParts.push(formatBytes(item.totalBytes));
    else if (file && file.size != null) metaParts.push(formatBytes(file.size));
    if (!hasMulti && file && file.mime) metaParts.push(file.mime);
    var sharedCount = (item.files || []).filter(function (f) { return f.albumShared; }).length;
    if (sharedCount) {
      if (!hasMulti) metaParts.push('In album');
      else if (sharedCount === item.files.length) metaParts.push('All in album');
      else metaParts.push(sharedCount + ' of ' + item.files.length + ' in album');
    }
    var dateStr = isTrash ? formatDateTime(item.deletedAt) : formatDate(item.createdAt);
    if (dateStr) metaParts.push((isTrash ? 'Trashed ' : 'Added ') + dateStr);

    var hasSavedFiles = Boolean(file && file.name);
    var displayStatus = (item.status === 'failed' && hasSavedFiles) ? 'partial' : item.status;
    var status = el('span', { class: 'status ' + displayStatus, text: statusLabel(displayStatus) });
    var metaChildren = [];
    metaParts.forEach(function (text, i) {
      if (i > 0) metaChildren.push(el('span', { class: 'sep', text: '·', attrs: { 'aria-hidden': 'true' } }));
      metaChildren.push(el('span', { text: text }));
    });
    if (metaParts.length) metaChildren.push(el('span', { class: 'sep', text: '·', attrs: { 'aria-hidden': 'true' } }));
    metaChildren.push(status);

    var policyNote = null;
    if (item.status === 'takedown') {
      policyNote = el('p', { class: 'item-meta', text: 'This item was removed and can no longer be played or downloaded.' });
    } else if (item.status === 'failed' && !hasSavedFiles) {
      policyNote = el('p', { class: 'item-meta', text: 'The download did not finish, so there is no file to play.' });
    } else if (item.status === 'partial' || (item.status === 'failed' && hasSavedFiles)) {
      policyNote = el('p', { class: 'item-meta', text: 'Only part of this item was saved. Saved files can still be played or downloaded.' });
    }

    var main = el('div', { class: 'item-main' }, [
      name,
      el('div', { class: 'item-meta' }, metaChildren),
      policyNote
    ]);

    var actions = el('div', { class: 'item-actions' });
    var canUseFile = hasSavedFiles && !isTrash && item.status !== 'takedown';
    var subList = null;
    if (canUseFile && hasMulti) {
      var openLibBtn = el('button', { type: 'button', class: 'btn ghost small', text: 'Open library (' + item.files.length + ')' });
      openLibBtn.addEventListener('click', function () { openPackView(item); });
      actions.appendChild(openLibBtn);
    } else {
      if (canUseFile && kind) {
        var playBtn = el('button', { type: 'button', class: 'btn ghost small' }, [svgIcon('play'), document.createTextNode('Play')]);
        playBtn.addEventListener('click', function () { openPlayer(item, file); });
        actions.appendChild(playBtn);
      }
      if (canUseFile) {
        var dlBtn = el('button', { type: 'button', class: 'btn ghost small' }, [svgIcon('download'), document.createTextNode('Download')]);
        dlBtn.addEventListener('click', function () { downloadItem(item, file, dlBtn); });
        actions.appendChild(dlBtn);
      }
    }
    if (isTrash) {
      var restoreBtn = el('button', { type: 'button', class: 'btn ghost small' }, [svgIcon('restore'), document.createTextNode('Restore')]);
      restoreBtn.addEventListener('click', function () { restoreItem(item, restoreBtn); });
      actions.appendChild(restoreBtn);

      var delForeverBtn = el('button', { type: 'button', class: 'btn danger small', text: 'Delete forever' });
      delForeverBtn.addEventListener('click', async function () {
        if (!window.confirm('Permanently delete “' + item.title + '”? This cannot be undone and immediately frees storage.')) return;
        delForeverBtn.disabled = true;
        try {
          await api('/api/vault/items/' + encodeURIComponent(item.id) + '?permanent=1', { method: 'DELETE' });
          announce('Deleted permanently.', 'good');
          refreshAll();
        } catch (err) {
          announce((err && err.message) || 'Could not delete item.', 'bad');
        } finally {
          delForeverBtn.disabled = false;
        }
      });
      actions.appendChild(delForeverBtn);
    } else {
      if (canUseFile) {
        var pubBtn = el('button', { type: 'button', class: 'btn ghost small', text: 'Add to album' });
        pubBtn.addEventListener('click', function () { openAlbumPickerForItem(item, pubBtn); });
        actions.appendChild(pubBtn);
      }
      var trashBtn = el('button', { type: 'button', class: 'btn quiet small', attrs: { 'aria-label': 'Move ' + item.title + ' to trash' } }, [svgIcon('trash')]);
      trashBtn.addEventListener('click', function () { askDelete(item); });
      actions.appendChild(trashBtn);
    }

    var rowChildren = [tile, main, actions];
    if (subList) rowChildren.push(subList);
    return el('li', { class: 'item', dataset: { id: item.id || '' } }, rowChildren);
  }

  function itemSignature(items) {
    return items.map(function (it) {
      return [it.id, it.title, it.status, it.totalBytes, it.createdAt, it.updatedAt, it.deletedAt,
        it.files.map(function (f) {
          return f.name + ':' + (f.originalName || '') + ':' + f.size + ':' + f.mime + ':' + (f.status || '') + ':' + (f.albumShared ? '1' : '0');
        }).join(',')].join('|');
    }).join(';');
  }

  function renderItems() {
    var list = $('itemList');
    var empty = $('itemsEmpty');
    var loading = $('libraryLoading');
    var isTrash = state.tab === 'trash';
    var q = state.query.trim();
    loading.hidden = true;
    $('libraryCount').textContent = String(state.items.length);

    if (state.usage) {
      // Count is shown only for the current view; totals are only known for the loaded list.
    }

    $('librarySummary').textContent = isTrash
      ? (state.items.length ? state.items.length + ' ' + plural(state.items.length, 'item') + ' waiting to be purged.' : 'Nothing in the trash.')
      : (q
        ? (state.items.length ? state.items.length + ' ' + plural(state.items.length, 'match') + ' for “' + q + '”.' : 'No matches for “' + q + '”.')
        : 'Everything you have saved. Use the buttons on a file to play, download or remove it.');

    if (!state.items.length) {
      empty.hidden = false;
      if (isTrash) {
        $('emptyTitle').textContent = 'The trash is empty';
        $('emptyText').textContent = 'Files you remove will wait here for 30 days before they are purged.';
      } else if (q) {
        $('emptyTitle').textContent = 'No files match that search';
        $('emptyText').textContent = 'Try a different word, or clear the search box to see the whole library.';
      } else {
        $('emptyTitle').textContent = 'Nothing saved yet';
        $('emptyText').textContent = 'Paste a file link in the box above to add your first file.';
      }
      list.replaceChildren();
      return;
    }
    empty.hidden = true;
    var frag = document.createDocumentFragment();
    state.items.forEach(function (item) { frag.appendChild(createItemRow(item)); });
    list.replaceChildren(frag);
  }

  function loadItems(options) {
    var opts = options || {};
    var isTrash = state.tab === 'trash';
    var q = isTrash ? '' : state.query.trim();
    var params = [];
    if (isTrash) params.push('trashed=1');
    if (q) params.push('q=' + encodeURIComponent(q));
    var path = '/api/vault/items' + (params.length ? '?' + params.join('&') : '');

    if (!opts.silent) {
      var loading = $('libraryLoading');
      if (loading) loading.hidden = false;
    }

    state.itemsLoading = true;
    return api(path).then(function (data) {
      var rows = data && (data.items || data);
      state.items = (Array.isArray(rows) ? rows : []).map(normaliseItem);
      state.itemSignature = itemSignature(state.items);
      hideError('libraryError');
      renderItems();
      if (!isTrash && packView.item) {
        var freshPack = state.items.find(function (it) { return it.id === packView.item.id; });
        if (freshPack) { packView.item = freshPack; renderPackGrid(); }
      }
      hideGlobalError();
      return state.items;
    }).catch(function (err) {
      if (err && (err.status === 401 || err.code === 'auth_required')) {
        showGlobalError(err);
      }
      showError('libraryError', 'libraryErrorText', describeError(err, 'library'));
      var loading = $('libraryLoading');
      if (loading) loading.hidden = true;
      return null;
    }).then(function (result) {
      state.itemsLoading = false;
      return result;
    });
  }

  function refreshLibrarySilently() {
    if (document.hidden) return;
    loadItems({ silent: true });
  }

  function setTab(tab) {
    if (tab !== 'library' && tab !== 'trash') return;
    if (state.tab === tab) return;
    state.tab = tab;
    var libTab = $('tabLibrary');
    var trashTab = $('tabTrash');
    libTab.setAttribute('aria-selected', tab === 'library' ? 'true' : 'false');
    trashTab.setAttribute('aria-selected', tab === 'trash' ? 'true' : 'false');
    libTab.tabIndex = tab === 'library' ? 0 : -1;
    trashTab.tabIndex = tab === 'trash' ? 0 : -1;
    $('itemsPanel').setAttribute('aria-labelledby', tab === 'trash' ? 'tabTrash' : 'tabLibrary');
    $('trashNote').hidden = tab !== 'trash';
    $('searchForm').hidden = tab !== 'library';
    if (tab === 'trash') {
      $('librarySummary').textContent = 'Loading the trash…';
    }
    loadItems({});
  }

  function askDelete(item) {
    var body = el('div');
    body.appendChild(el('p', {}, [
      document.createTextNode('Move '),
      el('strong', { text: item.title }),
      document.createTextNode(' to the trash?')
    ]));
    body.appendChild(el('p', {
      text: 'It will be permanently removed after 30 days, and it still counts toward your storage until then. This takes effect immediately. If any files are in albums, they are removed from those albums now.'
    }));
    openConfirm({
      title: 'Move to trash?',
      body: body,
      okText: 'Move to trash',
      okClass: 'btn danger',
      onOk: function () { return deleteItem(item); }
    });
  }

  function deleteItem(item) {
    return api('/api/vault/items/' + encodeURIComponent(item.id), { method: 'DELETE' }).then(function () {
      state.items = state.items.filter(function (x) { return x.id !== item.id; });
      state.itemSignature = itemSignature(state.items);
      renderItems();
      announce('Moved to trash. It will be purged after 30 days.', 'good');
      loadUsage(true);
      return loadItems({ silent: true });
    }).catch(function (err) {
      if (err && err.status === 404) {
        announce('That item was already removed. Refreshing the library.');
        loadItems({ silent: true });
        return null;
      }
      announce(describeError(err, 'library'), 'bad');
      return null;
    });
  }

  function restoreItem(item, button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    api('/api/vault/items/' + encodeURIComponent(item.id) + '/restore', { method: 'POST', body: {} }).then(function () {
      state.items = state.items.filter(function (x) { return x.id !== item.id; });
      state.itemSignature = itemSignature(state.items);
      renderItems();
      announce('Restored to your library.', 'good');
      loadUsage(true);
      loadItems({ silent: true });
    }).catch(function (err) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      if (err && err.status === 404) {
        announce('That item is no longer in the trash. Refreshing.');
        loadItems({ silent: true });
      } else {
        announce(describeError(err, 'library'), 'bad');
      }
    });
  }

  /* ------------------------------------------------------------------ *
   *  Confirm dialog
   * ------------------------------------------------------------------ */

  function openConfirm(options) {
    var dialog = $('confirmDialog');
    $('confirmTitle').textContent = options.title || 'Are you sure?';
    var body = $('confirmBody');
    if (options.body && options.body.nodeType) body.replaceChildren(options.body);
    else body.textContent = options.body || '';
    var ok = $('confirmOk');
    ok.textContent = options.okText || 'Confirm';
    ok.className = 'btn ' + (options.okClass || '');
    confirmAction = null;
    dialog.__onOk = options.onOk || null;
    dialog.showModal();
    $('confirmCancel').focus();
  }

  function closeConfirm() {
    var dialog = $('confirmDialog');
    confirmAction = null;
    if (dialog.open) dialog.close();
  }

  function confirmOk() {
    var dialog = $('confirmDialog');
    var fn = dialog.__onOk;
    dialog.__onOk = null;
    var ok = $('confirmOk');
    ok.disabled = true;
    ok.setAttribute('aria-busy', 'true');
    Promise.resolve().then(function () { return typeof fn === 'function' ? fn() : null; })
      .catch(function () { /* handled by the action */ })
      .then(function () {
        ok.disabled = false;
        ok.removeAttribute('aria-busy');
        if (dialog.open) dialog.close();
      });
  }

  /* ------------------------------------------------------------------ *
   *  Tickets, player and download
   * ------------------------------------------------------------------ */

  function mintTicket(fileName, kind) {
    return api('/api/vault/files/' + encodeURIComponent(fileName) + '/ticket', {
      method: 'POST', body: { kind: kind }
    }).then(function (data) {
      var url = data && (data.url || data.ticketUrl || data.href);
      if (!url) throw new ApiError(500, 'ticket_missing', '', true);
      var expiresAt = num(data.expiresAt, data.expires_at);
      var expiryDate = expiresAt != null ? parseDate(expiresAt) : parseDate(data.expiresAt || data.expires_at);
      return {
        url: url,
        expiresAt: expiryDate ? expiryDate.getTime() : null
      };
    });
  }

  function resolveFile(item) {
    if (item.files && item.files.length && item.files[0].name) return Promise.resolve(item.files[0]);
    return api('/api/vault/items/' + encodeURIComponent(item.id)).then(function (data) {
      var raw = data && data.item ? data.item : data;
      var files = data && Array.isArray(data.files) ? data.files : (raw && Array.isArray(raw.files) ? raw.files : []);
      var norm = normaliseItem(Object.assign({}, raw, { files: files }));
      item.files = norm.files;
      if (norm.title) item.title = norm.title;
      if (!item.files.length || !item.files[0].name) {
        throw new ApiError(404, 'not_found', '', false);
      }
      return item.files[0];
    });
  }

  function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function downloadItem(item, file, button) {
    if (button) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
    }
    resolveFile(item).then(function (f) {
      return mintTicket(f.name, 'download');
    }).then(function (ticket) {
      announce('Your download is starting.', 'neutral');
      window.location.assign(ticket.url);
      if (button) {
        setTimeout(function () {
          button.disabled = false;
          button.removeAttribute('aria-busy');
        }, 2500);
      }
    }).catch(function (err) {
      if (button) {
        button.disabled = false;
        button.removeAttribute('aria-busy');
      }
      announce(describeError(err, 'download'), 'bad');
    });
  }

  function clearPlayerTimer() {
    if (player.refreshTimer) {
      clearTimeout(player.refreshTimer);
      player.refreshTimer = null;
    }
  }

  function showPlayerError(message, showRetry) {
    showError('playerError', 'playerErrorText', message);
    var retry = $('playerRetry');
    if (retry) retry.hidden = !showRetry;
  }

  function hidePlayerError() {
    hideError('playerError');
  }

  function replaceStage(node) {
    var stage = $('playerStage');
    if (!stage) return;
    if (player.media) {
      try {
        if (window.MewImageViewer && typeof window.MewImageViewer.detach === 'function') {
          window.MewImageViewer.detach(player.media);
        }
      } catch (e) { /* noop */ }
      try {
        if (window.MewPlayer && typeof window.MewPlayer.destroy === 'function') {
          window.MewPlayer.destroy(player.media);
        } else {
          if (window.MewTimeline && typeof window.MewTimeline.detach === 'function') {
            window.MewTimeline.detach(player.media);
          }
          if (player.media.plyr && typeof player.media.plyr.destroy === 'function') {
            player.media.plyr.destroy();
          }
          player.media.pause();
          player.media.removeAttribute('src');
          player.media.load();
        }
      } catch (e) { /* noop */ }
      player.media = null;
    }
    stage.replaceChildren(node);
  }

  function buildMediaElement(kind, file, ticket) {
    var media;
    if (kind === 'image') {
      media = document.createElement('img');
      media.alt = fileDisplayName(file);
      return media;
    }
    if (kind === 'video') {
      media = document.createElement('video');
      media.className = 'plyr-player';
      if (file && file.name) media.dataset.mwpFile = file.name;
      var readyPreview = (ticket && ticket.previewStatus === 'ready')
        || (file && (file.previewStatus === 'ready' || file.preview_status === 'ready'));
      if (readyPreview) {
        media.dataset.mime = (ticket && ticket.previewMime) || file.previewMime || file.preview_mime || 'video/mp4';
      } else {
        var resolvedMime = (ticket && ticket.mime) || (file && file.mime) || '';
        if (resolvedMime) media.dataset.mime = resolvedMime;
        if (file && (file.originalName || file.original_name)) {
          media.dataset.originalName = file.originalName || file.original_name;
        }
      }
      media.setAttribute('playsinline', '');
      media.setAttribute('controls', '');
      media.setAttribute('preload', 'metadata');
      media.setAttribute('aria-label', 'Video player');
    } else {
      media = document.createElement('audio');
      media.setAttribute('controls', '');
      media.setAttribute('preload', 'metadata');
      media.setAttribute('aria-label', 'Audio player');
    }
    return media;
  }

  function openPlayer(item, file, opts) {
    var kind = mediaKindOf(item, file) || 'video';
    // Always open Vault videos on their own standalone watch page (matching
    // /files/:name identically). Images open in the inline Viewer.js modal.
    if (kind === 'video' && file && file.name) {
      window.location.href = '/vault/watch/' + encodeURIComponent(file.name);
      return;
    }
    var dialog = $('playerDialog');
    if (!dialog) return;
    player.open = true;
    player.item = item;
    player.file = file;
    player.autoAdvance = Boolean((opts && opts.autoAdvance) || (player.autoAdvance && !(opts && opts.autoAdvance === false)));
    player.mediaKind = kind;
    player.retryUsed = false;
    clearPlayerTimer();
    hidePlayerError();
    $('playerTitle').textContent = fileDisplayName(file) || item.title;
    var playableCount = ((item && item.files) || []).filter(function (f) { return Boolean(mediaKindOf(item, f)); }).length;
    var prevBtn = $('playerPrev');
    var nextBtn = $('playerNext');
    if (prevBtn) prevBtn.hidden = playableCount < 2;
    if (nextBtn) nextBtn.hidden = playableCount < 2;
    var meta = [];
    if (file.mime) meta.push(file.mime);
    if (file.size != null) meta.push(formatBytes(file.size));
    $('playerSub').textContent = meta.join(' · ') || 'Private stream';
    replaceStage(el('p', { class: 'player-wait', text: 'Preparing your file…' }));
    if (!dialog.open) dialog.showModal();
    startPlayback({ resumeAt: 0, autoPlay: true, retried: false });
  }

  function currentPlaybackTime() {
    try {
      if (player.media && Number.isFinite(player.media.currentTime)) return player.media.currentTime;
    } catch (e) { /* noop */ }
    return 0;
  }

  function wasPlaying() {
    try { return Boolean(player.media && !player.media.paused && !player.media.ended); } catch (e) { return false; }
  }

  function startPlayback(opts) {
    var options = opts || {};
    var resumeAt = options.resumeAt || 0;
    var shouldPlay = options.autoPlay !== false;
    var retried = Boolean(options.retried);
    var token = (player.seq += 1);
    var file = player.file;
    if (!player.open || !file) return Promise.resolve();
    hidePlayerError();
    clearPlayerTimer();

    if (!state.mediaElementVisible) {
      $('playerStage').replaceChildren(el('p', { class: 'player-wait', text: 'Preparing your file…' }));
    }

    return mintTicket(file.name, 'stream').then(function (ticket) {
      if (token !== player.seq || !player.open) return;
      player.retryUsed = retried;
      player.expiresAt = ticket.expiresAt || 0;

      var media = buildMediaElement(player.mediaKind, file, ticket);
      player.media = media;

      if (player.mediaKind === 'image') {
        media.addEventListener('error', function () {
          handleMediaError(token);
        }, { once: true });
        media.addEventListener('load', function () {
          if (token !== player.seq || !player.open) return;
          if (window.MewImageViewer && typeof window.MewImageViewer.attach === 'function') {
            window.MewImageViewer.attach(media, { inline: true, minHeight: 420 });
          }
        }, { once: true });
        $('playerStage').replaceChildren(media);
        media.src = ticket.url;
        return;
      }

      media.addEventListener('loadedmetadata', function () {
        if (token !== player.seq || !player.open) return;
        if (resumeAt > 0) {
          try {
            var duration = Number.isFinite(media.duration) ? media.duration : null;
            var target = duration != null ? Math.min(resumeAt, Math.max(0, duration - 0.25)) : resumeAt;
            if (target > 0) media.currentTime = target;
          } catch (e) { /* seeking before metadata can fail; ignore */ }
        }
        if (shouldPlay) {
          var attempt = media.play();
          if (attempt && typeof attempt.catch === 'function') attempt.catch(function () { /* keep controls available */ });
        }
      }, { once: true });

      media.addEventListener('error', function () {
        handleMediaError(token);
      });

      media.addEventListener('playing', function () {
        if (token !== player.seq) return;
        hidePlayerError();
        scheduleTicketRefresh(token);
      });

      media.addEventListener('waiting', function () {
        // no-op; the native control shows its own spinner
      });

      media.addEventListener('ended', function () {
        if (token !== player.seq || !player.open || !player.autoAdvance) return;
        stepPlayerFile(1);
      });

      $('playerStage').replaceChildren(media);
      media.src = ticket.url;
      if (player.mediaKind === 'video') {
        if (window.MewPlayer && typeof window.MewPlayer.scan === 'function') {
          try { window.MewPlayer.scan($('playerStage')); } catch (e) { /* keep native controls */ }
        } else if (window.MewTimeline && typeof window.MewTimeline.attach === 'function') {
          try { window.MewTimeline.attach(media); } catch (e) { /* optional */ }
        }
      }
      if (!media._mwpMpegTs && !media._mwpHls) {
        try { media.load(); } catch (e) { /* noop */ }
      }

      // If a browser allows autoplay we can start even before metadata arrives.
      if (!ticket.expiresAt) scheduleTicketRefresh(token);
    }).catch(function (err) {
      if (token !== player.seq) return;
      showPlayerError(describeError(err, 'player'), true);
    });
  }

  function handleMediaError(token) {
    if (token !== player.seq || !player.open) return;
    if (!player.retryUsed) {
      // The ticket may have expired under the player. Re-ticket once and keep the position.
      retryMedia({ manual: false });
    } else {
      showPlayerError('This file could not be played. It may be damaged or in a format the browser cannot play.', true);
    }
  }

  function retryMedia(opts) {
    var options = opts || {};
    if (!player.open) return;
    var at = currentPlaybackTime();
    var shouldPlay = wasPlaying() || options.manual;
    var manual = Boolean(options.manual);
    player.retryUsed = manual ? false : true;
    return startPlayback({ resumeAt: at, autoPlay: shouldPlay, retried: !manual }).then(function () {
      // startPlayback handles its own error rendering.
    });
  }

  function scheduleTicketRefresh(token) {
    clearPlayerTimer();
    if (!player.open || !player.expiresAt) return;
    var remaining = player.expiresAt - Date.now() - 15000;
    var delay = Math.max(1000, Math.min(remaining, 10 * 60 * 1000));
    player.refreshTimer = setTimeout(function () {
      if (token !== player.seq || !player.open) return;
      refreshTicket();
    }, delay);
  }

  function refreshTicket() {
    if (!player.open || !player.file) return;
    var token = player.seq;
    var at = currentPlaybackTime();
    var playing = wasPlaying();
    // Only refresh if we are still on the same playback session.
    mintTicket(player.file.name, 'stream').then(function (ticket) {
      if (token !== player.seq || !player.open || !player.media) return;
      var media = player.media;
      var wasAt = at;
      // Swap the source without tearing down the element, so the current
      // timestamp and playback position are preserved.
      function onLoaded() {
        media.removeEventListener('loadedmetadata', onLoaded);
        if (token !== player.seq) return;
        try { if (wasAt > 0) media.currentTime = wasAt; } catch (e) { /* noop */ }
        if (playing) {
          var p = media.play();
          if (p && typeof p.catch === 'function') p.catch(function () {});
        }
        player.expiresAt = ticket.expiresAt || 0;
        scheduleTicketRefresh(token);
      }
      media.addEventListener('loadedmetadata', onLoaded);
      if (media._mwpMpegTs && window.MewPlayer && typeof window.MewPlayer.destroyMpegTsPlayer === 'function') {
        window.MewPlayer.destroyMpegTsPlayer(media);
        media._mwpMpegTsFailed = false;
        media.src = ticket.url;
        if (typeof window.MewPlayer.attachMpegTsPlayer === 'function') {
          window.MewPlayer.attachMpegTsPlayer(media);
        }
      } else {
        media.src = ticket.url;
        if (!media._mwpHls) {
          try { media.load(); } catch (e) { /* noop */ }
        }
      }
    }).catch(function (err) {
      if (token !== player.seq) return;
      showPlayerError(describeError(err, 'player'), true);
    });
  }

  function closePlayer() {
    var dialog = $('playerDialog');
    player.open = false;
    player.seq += 1;
    clearPlayerTimer();
    hidePlayerError();
    if (player.media) {
      try {
        player.media.pause();
        player.media.removeAttribute('src');
        player.media.load();
      } catch (e) { /* noop */ }
      player.media = null;
    }
    $('playerStage').replaceChildren();
    player.item = null;
    player.file = null;
    if (dialog.open) dialog.close();
  }

  /* ------------------------------------------------------------------ *
   *  Polling
   * ------------------------------------------------------------------ */

  function hasActiveWork() {
    return state.transfers.some(isActiveTransfer) || state.items.some(isActiveItem);
  }

  function schedulePoll(delay) {
    if (document.hidden) return;
    if (state.pollTimer) {
      if (delay == null || delay >= 0) {
        if (delay == null) return;
        clearTimeout(state.pollTimer);
      }
    }
    var wait = delay != null ? delay : POLL_FAST;
    state.pollTimer = setTimeout(pollTick, wait);
  }

  function pollTick() {
    state.pollTimer = null;
    if (document.hidden) return;
    if (state.pollBusy) { schedulePoll(POLL_FAST); return; }
    state.pollBusy = true;

    var tasks = [];
    var activeTransfers = state.transfers.some(isActiveTransfer);
    if (activeTransfers) tasks.push(loadTransfers(true).then(function () { return true; }));
    else if (state.items.some(isActiveItem)) tasks.push(Promise.resolve(false));

    // While a transfer runs, refresh items too, so the library shows what arrived.
    if (activeTransfers || state.items.some(isActiveItem)) {
      tasks.push(loadItems({ silent: true }).then(function (items) {
        if (!items) return items;
        // Show the library list while transfers are still running, but do not
        // re-render the trash tab with the active library list.
        return items;
      }));
    }

    Promise.all(tasks).then(function () {
      state.pollErrors = 0;
      var active = hasActiveWork();
      if (active) {
        var elapsed = Date.now() - (state.pollStartedAt || Date.now());
        var delay = (activeTransfers && !state.itemPollOnly) ? POLL_FAST : POLL_FAST;
        if (elapsed > 120000) delay = 4000;
        schedulePoll(delay);
        if (!state.pollStartedAt) state.pollStartedAt = Date.now();
      } else {
        state.pollStartedAt = 0;
        // One last refresh of usage when everything settles.
        loadUsage(true);
      }
    }).catch(function () {
      state.pollErrors += 1;
      if (hasActiveWork()) {
        var delay = state.pollErrors >= MAX_POLL_ERRORS ? POLL_SLOW : Math.min(POLL_SLOW, POLL_FAST * Math.pow(2, state.pollErrors));
        schedulePoll(delay);
      }
    }).then(function () {
      state.pollBusy = false;
    });
  }

  function ensurePolling() {
    if (hasActiveWork()) {
      if (!state.pollStartedAt) state.pollStartedAt = Date.now();
      schedulePoll(0);
    }
  }

  /* ------------------------------------------------------------------ *
   *  Initial load and wiring
   * ------------------------------------------------------------------ */

  function refreshAll() {
    hideGlobalError();
    return Promise.all([
      loadTransfers(false),
      loadItems({}),
      loadUsage(false),
      loadPlans()
    ]).then(function () {
      var active = hasActiveWork();
      if (active) {
        state.pollErrors = 0;
        state.pollStartedAt = Date.now();
        schedulePoll(POLL_FAST);
      } else {
        state.pollStartedAt = 0;
      }
    });
  }

  function wire() {
    $('transferForm').addEventListener('submit', submitTransfer);
    var torrentBtn = $('torrentUploadBtn');
    var packBackBtn = $('packBackBtn');
    if (packBackBtn) packBackBtn.addEventListener('click', closePackView);
    var packAlbumBtn = $('packAlbumBtn');
    if (packAlbumBtn) packAlbumBtn.addEventListener('click', function () {
      if (!packView.item) return;
      openAlbumPickerForItem(packView.item, packAlbumBtn);
    });
    var packPlayAllBtn = $('packPlayAllBtn');
    if (packPlayAllBtn) packPlayAllBtn.addEventListener('click', function () {
      if (!packView.item) return;
      var firstVideo = (packView.filtered.length ? packView.filtered : (packView.item.files || []))
        .find(function (f) { return mediaKindOf(packView.item, f) === 'video'; });
      if (!firstVideo) { announce('No videos in this view to play.', 'bad'); return; }
      openPlayer(packView.item, firstVideo, { autoAdvance: true });
    });
    var packSearch = $('packSearchInput');
    if (packSearch) packSearch.addEventListener('input', function () {
      packView.query = packSearch.value;
      packView.limit = 60;
      renderPackGrid();
    });
    var packSort = $('packSortSelect');
    if (packSort) packSort.addEventListener('change', function () {
      packView.sort = packSort.value;
      renderPackGrid();
    });
    document.querySelectorAll('[data-pack-filter]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        packView.filter = btn.dataset.packFilter;
        packView.limit = 60;
        document.querySelectorAll('[data-pack-filter]').forEach(function (b) {
          b.setAttribute('aria-selected', String(b === btn));
        });
        renderPackGrid();
      });
    });
    var packMore = $('packMoreBtn');
    if (packMore) packMore.addEventListener('click', function () {
      packView.limit += 60;
      renderPackGrid();
    });
    var playerPrev = $('playerPrev');
    var playerNext = $('playerNext');
    if (playerPrev) playerPrev.addEventListener('click', function () { stepPlayerFile(-1); });
    if (playerNext) playerNext.addEventListener('click', function () { stepPlayerFile(1); });
    var torrentInput = $('torrentFileInput');
    if (torrentBtn && torrentInput) {
      torrentBtn.addEventListener('click', function () { torrentInput.click(); });
      torrentInput.addEventListener('change', async function () {
        var file = torrentInput.files && torrentInput.files[0];
        torrentInput.value = '';
        if (!file) return;
        if (/\.(txt|magnet)$/i.test(file.name)) {
          try {
            var text = await file.text();
            $('urlInput').value = text.trim();
            $('urlInput').focus();
            announce('Loaded links from ' + file.name + ' — click Add to vault.', 'good');
          } catch (e) {
            showFormError('Could not read that file.', null);
          }
          return;
        }
        if (file.size > 10 * 1024 * 1024) {
          showFormError('That .torrent file is larger than 10 MB.', null);
          return;
        }
        torrentBtn.disabled = true;
        torrentBtn.textContent = 'Uploading…';
        try {
          var res = await fetch('/api/vault/torrents', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/x-bittorrent', Accept: 'application/json' },
            body: file,
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok) {
            var msg = (data && data.error && data.error.message) || 'Could not upload that .torrent file.';
            showFormError(msg, null);
          } else {
            announce(data.duplicate ? 'Already in your vault.' : 'Torrent added. Finding peers…', 'good');
            refreshAll();
          }
        } catch (e) {
          showFormError('Could not upload that .torrent file.', null);
        } finally {
          torrentBtn.disabled = false;
          torrentBtn.textContent = 'Upload .torrent / .txt';
        }
      });
    }
    $('formRetry').addEventListener('click', function () {
      if (state.formErrorRetry) state.formErrorRetry();
    });
    $('urlInput').addEventListener('input', function () {
      $('urlInput').removeAttribute('aria-invalid');
      if (!$('formError').hidden) hideError('formError');
    });
    $('refreshBtn').addEventListener('click', function () {
      refreshAll();
      announce('Refreshing your vault…', 'neutral');
    });
    var emptyTrashBtn = $('emptyTrashBtn');
    if (emptyTrashBtn) {
      emptyTrashBtn.addEventListener('click', async function () {
        if (!window.confirm('Permanently delete ALL items in Trash? This cannot be undone.')) return;
        emptyTrashBtn.disabled = true;
        try {
          var res = await api('/api/vault/trash/empty', { method: 'POST', body: {} });
          announce('Emptied trash (' + ((res && res.purged) || 0) + ' removed).', 'good');
          refreshAll();
        } catch (err) {
          announce((err && err.message) || 'Could not empty trash.', 'bad');
        } finally {
          emptyTrashBtn.disabled = false;
        }
      });
    }
    $('usageRetry').addEventListener('click', function () {
      hideError('usageError');
      loadUsage(false);
    });
    $('transfersRetry').addEventListener('click', function () {
      hideError('transfersError');
      loadTransfers(false);
    });
    $('libraryRetry').addEventListener('click', function () {
      hideError('libraryError');
      loadItems({});
    });

    $('tabLibrary').addEventListener('click', function () { setTab('library'); });
    $('tabTrash').addEventListener('click', function () { setTab('trash'); });
    [$('tabLibrary'), $('tabTrash')].forEach(function (tab, idx, arr) {
      tab.addEventListener('keydown', function (event) {
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          event.preventDefault();
          var next = arr[(idx + 1) % arr.length];
          next.focus();
          next.click();
        }
      });
    });

    $('searchForm').addEventListener('submit', function (event) {
      event.preventDefault();
      clearTimeout(searchTimer);
      state.query = $('searchInput').value;
      loadItems({});
    });
    $('searchInput').addEventListener('input', function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        var next = $('searchInput').value;
        if (next === state.query) return;
        state.query = next;
        loadItems({ silent: true });
      }, 320);
    });

    $('confirmCancel').addEventListener('click', closeConfirm);
    $('confirmCancelX').addEventListener('click', closeConfirm);
    $('confirmOk').addEventListener('click', confirmOk);
    $('confirmDialog').addEventListener('close', function () {
      $('confirmDialog').__onOk = null;
      confirmAction = null;
    });
    $('confirmDialog').addEventListener('cancel', function () {
      $('confirmDialog').__onOk = null;
      confirmAction = null;
    });

    $('playerClose').addEventListener('click', closePlayer);
    $('playerRetry').addEventListener('click', function () {
      hidePlayerError();
      retryMedia({ manual: true });
    });
    $('playerDialog').addEventListener('close', function () {
      if (player.open) closePlayer();
    });
    $('playerDialog').addEventListener('cancel', function () {
      // Native cancel closes the dialog; 'close' listener cleans up the media.
    });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        if (state.pollTimer) {
          clearTimeout(state.pollTimer);
          state.pollTimer = null;
        }
      } else if (!player.open) {
        ensurePolling();
      }
    });

    window.addEventListener('pagehide', function () {
      clearPlayerTimer();
    });
  }

  function init() {
    wire();
    refreshAll();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
