'use strict';

// Capacity pool over several Hugging Face accounts.
//
// Placement is a pure function of (quota, stored bytes, reserved bytes, health),
// so the decision is reproducible and easy to reason about. Capacity is not
// tracked by the provider: HF exposes no quota endpoint, so stored bytes come
// from our own metadata rows (reconciled from the bucket when asked) and
// in-flight bytes come from reservations made at upload init.
//
// Health mirrors the Discord storage behaviour: a failure cools an account down
// with exponential backoff instead of failing every request; one bad account
// never takes the whole upload path down while another has room.

const { HfAccount, HfError } = require('./hf');

const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;
const RESERVATION_TTL_MS = 24 * 60 * 60 * 1000;

function normaliseVisibility(value) {
  return String(value || '').toLowerCase() === 'private' ? 'private' : 'public';
}

class HfPool {
  constructor(accounts, options = {}) {
    this.logger = options.logger || console;
    this.accounts = (accounts || []).map(options.createAccount
      ? options.createAccount
      : entry => new HfAccount(entry)).filter(account => account.configured);
    this.byId = new Map(this.accounts.map(account => [account.id, account]));
    this.usage = new Map(); // accountId -> confirmed stored bytes
    this.reservations = new Map(); // upload token key -> { accountId, size, at }
    this.health = new Map(this.accounts.map(account => [account.id, {
      failures: 0, until: 0, lastName: '', lastError: '', draining: false,
    }]));
    this.usageProvider = options.usageProvider || null;
    this.lastRefresh = 0;
  }

  get enabled() {
    return this.accounts.length > 0;
  }

  get(id) {
    return this.byId.get(String(id)) || null;
  }

  /* ------------------------------ capacity ------------------------------ */

  reservedFor(accountId) {
    let total = 0;
    for (const entry of this.reservations.values()) {
      if (entry.accountId === accountId) total += entry.size;
    }
    return total;
  }

  // A user's own in-flight uploads count against their quota too, otherwise a
  // client could start several uploads that each pass the check individually.
  reservedForOwner(ownerHash) {
    if (!ownerHash) return 0;
    let total = 0;
    for (const entry of this.reservations.values()) {
      if (entry.owner === ownerHash) total += entry.size;
    }
    return total;
  }

  used(accountId) {
    return (this.usage.get(accountId) || 0) + this.reservedFor(accountId);
  }

  headroom(account) {
    return account.quotaBytes - this.used(account.id);
  }

  // Replace confirmed usage with the authoritative per-account totals. Called
  // at boot and periodically; reservations are untouched because those bytes
  // are not in the database yet.
  syncUsage(rows) {
    const next = new Map(this.accounts.map(account => [account.id, 0]));
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = String(row.account_id || row.accountId || '');
      if (!next.has(id)) continue;
      next.set(id, Number(row.bytes) || 0);
    }
    this.usage = next;
    this.lastRefresh = Date.now();
    return this.stats();
  }

  async refreshUsage() {
    const hfToken = process.env.HF_TOKEN || process.env.SUPA_HF_TOKEN || '';
    const hfAccounts = this.accounts.filter(account => account && (account.provider || 'hf') === 'hf' && account.namespace && account.bucket);
    if (hfToken && hfAccounts.length) {
      let updated = 0;
      for (const account of hfAccounts) {
        try {
          const res = await fetch(
            `https://huggingface.co/api/buckets/${encodeURIComponent(account.namespace)}/${encodeURIComponent(account.bucket)}`,
            { headers: { Authorization: `Bearer ${hfToken}` }, signal: AbortSignal.timeout(8000) }
          );
          if (!res.ok) continue;
          const info = await res.json();
          if (info && Number.isFinite(Number(info.size))) {
            this.usage.set(account.id, Math.max(0, Number(info.size)));
            updated += 1;
          }
        } catch { /* fall back below for accounts that fail */ }
      }
      if (updated === this.accounts.length) return this.stats();
    }
    if (!this.usageProvider) return this.stats();
    try {
      const rows = await this.usageProvider();
      return this.syncUsage(rows);
    } catch (err) {
      this.logger.warn(`[hf] usage refresh failed: ${err.message}`);
      return this.stats();
    }
  }

  // Ask every bucket whether it still answers. One broken token used to fail at
  // upload time (500 to the user, after the browser had already uploaded
  // nothing); now it is discovered up front and the account is marked draining.
  async probe({ timeout = 8000 } = {}) {
    const results = [];
    for (const account of this.accounts) {
      let ok = false;
      let error = '';
      try {
        ok = typeof account.probe === 'function'
          ? await account.probe({ timeout })
          : true; // a fake/mock account in tests has nothing to prove
        if (ok) {
          this.noteSuccess(account.id);
        } else {
          error = 'bucket did not answer with 200';
          this.noteFailure(account.id, Object.assign(new Error(error), { status: 0 }));
        }
      } catch (err) {
        ok = false;
        error = err && err.message ? err.message : 'probe failed';
        this.noteFailure(account.id, err);
      }
      results.push({ id: account.id, ok, error });
    }
    this.probedAt = Date.now();
    return results;
  }

  // Is the large-upload path worth offering at all right now?
  isAvailable() {
    if (!this.enabled) return false;
    const now = Date.now();
    return this.accounts.some(account => this.isUsable(account.id, now) && this.headroom(account) > 0);
  }

  // Non-secret view for /api/metrics and /api/config.
  snapshot() {
    const now = Date.now();
    return {
      enabled: this.enabled,
      available: this.isAvailable(),
      probedAt: this.probedAt || 0,
      accounts: this.accounts.map(account => {
        const health = this.health.get(account.id) || {};
        return {
          id: account.id,
          provider: account.provider || 'hf',
          priority: Number(account.priority) || 0,
          visibility: normaliseVisibility(account.visibility),
          quotaBytes: account.quotaBytes,
          usedBytes: this.used(account.id),
          headroomBytes: Math.max(0, this.headroom(account)),
          healthy: this.isUsable(account.id, now),
          draining: Boolean(health.draining),
          failures: health.failures || 0,
          lastError: health.lastError || '',
        };
      }),
    };
  }

  isUsable(accountId, now = Date.now()) {
    const health = this.health.get(accountId);
    if (!health || health.draining) return false;
    return health.until <= now;
  }

  // Highest priority wins first (so owned S3 servers take new writes ahead of
  // HF fallback buckets); within the same priority, most headroom wins.
  // Size must fit entirely in one account because a single multipart upload
  // cannot span two buckets.
  // `visibility` restricts placement to buckets with that policy, so a request
  // for private storage can never silently land in a public bucket.
  pick(size, { exclude = [], visibility = null } = {}) {
    const now = Date.now();
    const skip = new Set(exclude);
    const wanted = visibility ? normaliseVisibility(visibility) : null;
    let best = null;
    let bestPriority = -Infinity;
    let bestHeadroom = 0;
    for (const account of this.accounts) {
      if (skip.has(account.id)) continue;
      if (wanted && normaliseVisibility(account.visibility) !== wanted) continue;
      if (!this.isUsable(account.id, now)) continue;
      const headroom = this.headroom(account);
      if (headroom < size) continue;
      const priority = Number(account.priority) || 0;
      if (!best || priority > bestPriority || (priority === bestPriority && headroom > bestHeadroom)) {
        best = account;
        bestPriority = priority;
        bestHeadroom = headroom;
      }
    }
    return best;
  }

  /* ---------------------------- reservations ---------------------------- */

  reserve(key, accountId, size, owner = null) {
    this.reservations.set(String(key), {
      accountId: String(accountId),
      size: Number(size) || 0,
      owner: owner || null,
      at: Date.now(),
    });
  }

  release(key) {
    this.reservations.delete(String(key));
  }

  // A completed upload stops being a reservation and becomes confirmed usage,
  // so capacity is not double-counted while the DB row propagates.
  commit(key) {
    const entry = this.reservations.get(String(key));
    if (!entry) return;
    this.reservations.delete(String(key));
    this.usage.set(entry.accountId, (this.usage.get(entry.accountId) || 0) + entry.size);
  }

  // Abandoned sessions hold capacity forever otherwise: the client may never
  // call complete or abort (closed tab, crashed browser).
  sweepReservations(now = Date.now()) {
    let released = 0;
    for (const [key, entry] of this.reservations) {
      if (now - entry.at > RESERVATION_TTL_MS) {
        this.reservations.delete(key);
        released++;
      }
    }
    return released;
  }

  /* ------------------------------- health ------------------------------- */

  noteSuccess(accountId) {
    const health = this.health.get(String(accountId));
    if (!health) return;
    health.failures = 0;
    health.until = 0;
  }

  noteFailure(accountId, err) {
    const health = this.health.get(String(accountId));
    if (!health) return;
    const status = err instanceof HfError ? err.status : Number(err && err.status) || 0;
    const retryAfterMs = err instanceof HfError ? err.retryAfterMs : 0;
    const now = Date.now();

    // 401/403 means the credential is wrong or revoked: cool down hard and do
    // not hammer the endpoint with a call that will never succeed.
    if (status === 401 || status === 403) {
      health.failures += 1;
      const wait = Math.min(BACKOFF_MAX_MS, Math.max(10 * 60_000, BACKOFF_BASE_MS * 2 ** health.failures));
      health.until = now + wait;
      health.lastName = err && err.code ? err.code : `http-${status}`;
      health.lastError = err && err.message ? err.message : `HTTP ${status}`;
      return;
    }

    if (status === 429) {
      health.failures += 1;
      health.until = now + Math.max(retryAfterMs, 30_000);
      health.lastName = 'throttled';
      health.lastError = err && err.message ? err.message : 'rate limited';
      return;
    }

    if (status >= 500 || status === 0) {
      health.failures += 1;
      const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, health.failures - 1));
      health.until = now + wait;
      health.lastName = err && err.code ? err.code : `http-${status || 'network'}`;
      health.lastError = err && err.message ? err.message : 'storage unavailable';
      return;
    }

    // 4xx other than auth/quota is a request problem, not an account problem.
    health.lastName = err && err.code ? err.code : `http-${status}`;
    health.lastError = err && err.message ? err.message : '';
  }

  setDraining(accountId, draining) {
    const health = this.health.get(String(accountId));
    if (health) health.draining = Boolean(draining);
  }

  stats() {
    return this.accounts.map(account => {
      const health = this.health.get(account.id);
      return {
        id: account.id,
        namespace: account.namespace,
        bucket: account.bucket,
        visibility: account.visibility,
        quotaBytes: account.quotaBytes,
        usedBytes: this.used(account.id),
        reservedBytes: this.reservedFor(account.id),
        headroomBytes: this.headroom(account),
        state: health && health.draining ? 'draining' : this.isUsable(account.id) ? 'ok' : 'cooling',
        failures: health ? health.failures : 0,
        cooldownUntil: health ? health.until : 0,
        lastError: health ? health.lastError : '',
      };
    });
  }

  /* ------------------------------ operations ----------------------------- */

  // Try each eligible account in headroom order until one accepts the
  // CreateMultipartUpload. A dead credential falls through instead of returning
  // a 500 to the user.
  async createMultipart(key, { size, mime, visibility = null }) {
    const tried = [];
    for (;;) {
      const account = this.pick(size, { exclude: tried, visibility });
      if (!account) {
        // Distinguish "full" (507, a permanent answer until files expire) from
        // "cooling down" (503, retry later). The client already knows these
        // statuses, so the user gets a specific message instead of a 500.
        const usable = this.accounts.filter(a => this.isUsable(a.id) && !tried.includes(a.id));
        if (usable.length) {
          throw new HfError('All storage accounts are at capacity.', {
            status: 507, code: 'InsufficientStorage',
          });
        }
        throw new HfError('Storage is temporarily unavailable.', {
          status: 503, code: 'StorageUnavailable',
        });
      }
      tried.push(account.id);
      try {
        const uploadId = await account.createMultipart(key, { mime });
        this.noteSuccess(account.id);
        return { account, uploadId };
      } catch (err) {
        this.logger.warn(`[hf] ${account.id} refused createMultipart: ${err.message}`);
        this.noteFailure(account.id, err);
      }
    }
  }

  async removeObject(accountId, key, size = 0) {
    const account = this.get(accountId);
    if (!account) {
      // The account was removed from config after the upload. Its bytes are no
      // longer ours to bill, but the metadata row must still expire cleanly.
      this.logger.warn(`[hf] cannot delete ${key}: account ${accountId} is no longer configured`);
      return false;
    }
    await account.remove(key);
    const stored = Number(this.usage.get(account.id)) || 0;
    this.usage.set(account.id, Math.max(0, stored - (Number(size) || 0)));
    return true;
  }
}

module.exports = { HfPool, RESERVATION_TTL_MS };
