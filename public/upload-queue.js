/* Bounded-concurrency upload queue for multi-file batches.
 *
 * Each item is uploaded by a caller-supplied `uploader(file, { signal, onProgress })`
 * function. The queue never has more than `concurrency` uploads in flight, so a
 * 100-file batch opens a handful of short-lived connections instead of 100 long
 * ones. That keeps us inside Cloudflare's per-connection read timeout and the
 * hub's per-IP throttle without changing the public API.
 *
 * The module is UMD so the same logic can be unit-tested under Node.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.UploadQueue = api.UploadQueue;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  // Only transient conditions deserve another attempt. A 401/403/413 will
  // fail identically every time and just burns the retry budget.
  function isRetryable(err) {
    if (err && err.retryable === false) return false;
    const status = Number(err && err.status);
    if (!status) return true; // network error, abort, or unknown failure
    return status === 408 || status === 409 || status === 429 || status >= 500;
  }

  class UploadQueue {
    constructor({
      concurrency = 5, retries = 2, uploader, onUpdate,
      persistHistory = true, adaptive = false, minConcurrency = 1, maxConcurrency = 16,
    } = {}) {
      this.concurrency = Math.max(1, Number(concurrency) || 5);
      this.retries = Math.max(0, Number(retries) || 0);
      if (typeof uploader !== 'function') throw new TypeError('uploader must be a function');
      this.uploader = uploader;
      this.onUpdate = typeof onUpdate === 'function' ? onUpdate : () => {};
      this.persistHistory = persistHistory;
      this.adaptive = Boolean(adaptive);
      this.minConcurrency = Math.max(1, Number(minConcurrency) || 1);
      this.maxConcurrency = Math.max(this.minConcurrency, Number(maxConcurrency) || 16);
      this.items = [];
      this.controllers = new Map();
      this.cancelled = false;
      this.running = false;
    }

    // items: [{ id, file, label }]. Returns the queue so calls can chain.
    add(files) {
      for (const file of Array.from(files || [])) {
        this.items.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file,
          label: file.name || 'file',
          status: 'queued',
          sent: 0,
          total: Number(file.size) || 0,
          attempts: 0,
          url: null,
          error: null,
        });
      }
      this.emit();
      return this;
    }

    get stats() {
      const by = status => this.items.filter(i => i.status === status).length;
      const totalBytes = this.items.reduce((n, i) => n + i.total, 0);
      const sentBytes = this.items.reduce((n, i) => n + (i.sent || 0), 0);
      return {
        total: this.items.length,
        queued: by('queued'),
        uploading: by('uploading'),
        processing: by('processing'),
        done: by('done'),
        failed: by('failed'),
        cancelled: by('cancelled'),
        percent: totalBytes ? Math.round(sentBytes / totalBytes * 100) : 0,
        concurrency: this.concurrency,
      };
    }

    emit() {
      if (this.persistHistory) this.saveHistory();
      this.onUpdate(this.stats, this.items);
    }

    saveHistory() {
      if (typeof localStorage === 'undefined') return;
      try {
        const existing = UploadQueue.loadHistory();
        const byId = new Map(existing.map(entry => [entry.id, entry]));
        for (const item of this.items) {
          byId.set(item.id, {
            id: item.id,
            label: item.label,
            total: item.total,
            sent: item.sent || 0,
            status: item.status,
            url: item.url || null,
            error: item.error || null,
            updatedAt: Date.now(),
          });
        }
        const merged = Array.from(byId.values())
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          .slice(0, 50);
        localStorage.setItem('mwp_upload_history', JSON.stringify(merged));
      } catch { /* private mode / quota full */ }
    }

    static loadHistory() {
      if (typeof localStorage === 'undefined') return [];
      try {
        const raw = JSON.parse(localStorage.getItem('mwp_upload_history') || '[]');
        return Array.isArray(raw) ? raw : [];
      } catch {
        return [];
      }
    }

    static clearHistory() {
      if (typeof localStorage === 'undefined') return;
      try { localStorage.removeItem('mwp_upload_history'); } catch { /* ignore */ }
    }

    async run() {
      if (this.running) return this.stats;
      this.running = true;
      this.cancelled = false;
      const active = new Set();
      let next = 0, clean = 0, penalty = false;
      while (!this.cancelled && (next < this.items.length || active.size)) {
        while (!this.cancelled && active.size < this.concurrency && next < this.items.length) {
          const item = this.items[next++];
          const task = this.process(item).then(result => {
            active.delete(task);
            if (result && result.penalized) penalty = true;
            if (result && result.ok) clean += 1;
            else clean = 0;
          });
          active.add(task);
        }
        if (!active.size) break;
        await Promise.race(active);
        if (this.adaptive) {
          if (penalty) {
            this.concurrency = Math.max(this.minConcurrency, Math.floor(this.concurrency / 2));
            penalty = false; clean = 0;
          } else if (clean >= 3 && this.concurrency < this.maxConcurrency) {
            this.concurrency += 1; clean = 0;
          }
        }
        this.emit();
      }
      this.running = false;
      this.emit();
      return this.stats;
    }

    async process(item) {
      let penalized = false;
      while (!this.cancelled && item.status !== 'cancelled' && item.attempts <= this.retries) {
        item.attempts += 1;
        const controller = new AbortController();
        this.controllers.set(item.id, controller);
        item.status = 'uploading';
        item.error = null;
        this.emit();
        try {
          const url = await this.uploader(item.file, {
            signal: controller.signal,
            onProgress: (sent, total) => {
              if (controller.signal.aborted) return;
              item.sent = Math.min(Number(sent) || 0, item.total);
              if (Number(total) > 0) item.total = Number(total);
              this.emit();
            },
            onStatus: status => { if (!controller.signal.aborted) { item.status = status; this.emit(); } },
          });
          if (controller.signal.aborted) throw new Error('Cancelled');
          item.url = url;
          item.status = 'done';
          item.sent = item.total;
          this.controllers.delete(item.id);
          this.emit();
          return { ok: true, penalized };
        } catch (err) {
          this.controllers.delete(item.id);
          if (this.cancelled || (controller.signal && controller.signal.aborted)) {
            item.status = 'cancelled';
            this.emit();
            return { ok: false, penalized };
          }
          item.error = err && err.message ? err.message : 'Upload failed.';
          if (Number(err && err.status) === 429 || Number(err && err.status) >= 500) penalized = true;
          if (isRetryable(err) && item.attempts <= this.retries) {
            item.status = 'queued';
            item.sent = 0;
            this.emit();
            await wait(Math.max(400 * 2 ** (item.attempts - 1), Number(err && err.retryAfterMs) || 0));
            continue;
          }
          item.status = 'failed';
          this.emit();
          return { ok: false, penalized };
        }
      }
      return { ok: false, penalized };
    }

    cancelItem(id) {
      const item = this.items.find(entry => entry.id === id);
      if (!item || !['queued', 'uploading', 'processing'].includes(item.status)) return;
      item.status = 'cancelled';
      this.controllers.get(id)?.abort();
      this.emit();
    }

    cancel() {
      this.cancelled = true;
      for (const controller of this.controllers.values()) controller.abort();
      for (const item of this.items) {
        if (item.status === 'queued' || item.status === 'uploading' || item.status === 'processing') {
          item.status = 'cancelled';
        }
      }
      this.emit();
    }
  }

  return { UploadQueue };
});
