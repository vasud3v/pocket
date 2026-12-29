'use strict';

// Typed vault error plus the single classifier used by the worker and delivery.
// Stable error codes are listed in §7.1 of the vault plan.

class VaultError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'VaultError';
    this.code = code || 'internal';
    if (extra.retryable !== undefined) this.retryable = Boolean(extra.retryable);
    if (extra.retryAfterMs !== undefined) this.retryAfterMs = Number(extra.retryAfterMs) || 0;
    if (extra.status !== undefined) this.status = extra.status;
    if (extra.reason !== undefined) this.reason = extra.reason;
  }
}

function retryAfterMsFrom(value) {
  if (value === undefined || value === null || value === '') return 0;
  const raw = Array.isArray(value) ? value[0] : value;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 5 * 60 * 1000);
  const when = Date.parse(String(raw));
  if (Number.isFinite(when)) return Math.max(0, Math.min(when - Date.now(), 5 * 60 * 1000));
  return 0;
}

// Returns { code, retryable, retryAfterMs }. Unknown errors are internal and
// retry once (the queue caps total attempts with VAULT_MAX_ATTEMPTS).
function classifyError(err) {
  if (!err) return { code: 'internal', retryable: true, retryAfterMs: 0 };
  const rawCode = String(err.code || '');
  const known = {
    blocked_target: false,
    invalid_url: false,
    source_denied: false,
    source_missing: false,
    source_rejected: false,
    source_unavailable: true,
    too_large: false,
    too_many_parts: false,
    empty_file: false,
    storage_unavailable: true,
    storage_rejected: false,
    lease_lost: false,
    cancelled: false,
    quota_exceeded: false,
    integrity_error: false,
    internal: true,
  };
  if (Object.prototype.hasOwnProperty.call(known, rawCode)) {
    return {
      code: rawCode,
      retryable: known[rawCode],
      retryAfterMs: retryAfterMsFrom(err.retryAfterMs),
    };
  }
  if (rawCode === 'source_unavailable' || err.retryable === true) {
    return { code: rawCode || 'source_unavailable', retryable: true, retryAfterMs: retryAfterMsFrom(err.retryAfterMs) };
  }
  if (rawCode === 'HfError' || /^5\d\d$/.test(String(err.status || ''))) {
    return { code: 'storage_unavailable', retryable: true, retryAfterMs: 0 };
  }
  if (/^4\d\d$/.test(String(err.status || ''))) {
    return { code: 'storage_rejected', retryable: false, retryAfterMs: 0 };
  }
  const msg = String(err.message || '');
  if (/ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|aborted/i.test(msg)) {
    return { code: 'source_unavailable', retryable: true, retryAfterMs: 0 };
  }
  return { code: 'internal', retryable: true, retryAfterMs: 0 };
}

module.exports = { VaultError, classifyError, retryAfterMsFrom };
