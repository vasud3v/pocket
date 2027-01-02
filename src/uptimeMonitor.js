'use strict';

// Lightweight in-process uptime monitor with rolling history persisted to
// DATA_DIR/uptime-history.json so status.html shows real uptime %, response
// latency bars, and recent outages across restarts — zero extra dependencies.

const fs = require('fs');
const path = require('path');

const MAX_SAMPLES = 90;
const MAX_INCIDENTS = 20;
const INTERVAL_SEC = Math.max(15, Number(process.env.UPTIME_PROBE_SECONDS) || 30);

const COMPONENTS = [
  { id: 'hub', label: 'Website & API' },
  { id: 'database', label: 'Database' },
  { id: 'storage', label: 'Storage pool' },
  { id: 'fleet', label: 'Fleet nodes' },
];

const history = {};
for (const c of COMPONENTS) history[c.id] = [];
let incidents = [];
let timer = null;
let probing = false;
let historyFile = '';

function loadHistory(dataDir) {
  if (!dataDir) return;
  historyFile = path.join(dataDir, 'uptime-history.json');
  try {
    const raw = fs.readFileSync(historyFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.history === 'object') {
      for (const c of COMPONENTS) {
        const list = parsed.history[c.id];
        if (Array.isArray(list)) history[c.id] = list.slice(-MAX_SAMPLES);
      }
    }
    if (Array.isArray(parsed && parsed.incidents)) {
      incidents = parsed.incidents.slice(-MAX_INCIDENTS);
    }
  } catch { /* fresh start */ }
}

function saveHistory() {
  if (!historyFile) return;
  try {
    fs.mkdirSync(path.dirname(historyFile), { recursive: true });
    fs.writeFileSync(historyFile, JSON.stringify({ history, incidents }));
  } catch { /* non-fatal */ }
}

function record(id, status, ms, detail) {
  const arr = history[id];
  if (!arr) return;
  const prev = arr.length ? arr[arr.length - 1] : null;
  const t = Date.now();
  arr.push({ t, s: status, ms: Number.isFinite(ms) ? Math.round(ms) : null });
  if (arr.length > MAX_SAMPLES) arr.splice(0, arr.length - MAX_SAMPLES);

  if (prev && prev.s !== status) {
    incidents.push({
      id,
      label: (COMPONENTS.find(c => c.id === id) || {}).label || id,
      from: prev.s,
      to: status,
      at: t,
      detail: detail ? String(detail).slice(0, 120) : '',
    });
    if (incidents.length > MAX_INCIDENTS) incidents.splice(0, incidents.length - MAX_INCIDENTS);
  }
}

async function probeDatabase({ dbBackend }) {
  const t0 = Date.now();
  if (dbBackend !== 'supabase') {
    return { status: 'up', ms: Date.now() - t0, detail: 'SQLite local' };
  }
  const sbUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const sbKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
  if (!sbUrl || !sbKey) return { status: 'down', ms: 0, detail: 'Not configured' };
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), 6000);
  try {
    const res = await fetch(`${sbUrl}/rest/v1/files?select=name&limit=1`, {
      headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}`, 'User-Agent': 'curl/8.5.0' },
      signal: ac.signal,
    });
    const ms = Date.now() - t0;
    if (res.ok) return { status: 'up', ms, detail: `HTTP ${res.status}` };
    return { status: 'down', ms, detail: `HTTP ${res.status}` };
  } catch (err) {
    return { status: 'down', ms: Date.now() - t0, detail: err && err.name === 'AbortError' ? 'Timeout' : 'Unreachable' };
  } finally {
    clearTimeout(to);
  }
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeComponent(c) {
  const samples = history[c.id] || [];
  const total = samples.length;
  const upCount = samples.filter(x => x.s === 'up').length;
  const degradedCount = samples.filter(x => x.s === 'degraded').length;
  const uptimePct = total > 0 ? Number((((upCount + degradedCount * 0.5) / total) * 100).toFixed(1)) : 100;
  const timed = samples.filter(x => Number.isFinite(x.ms) && x.ms >= 0).map(x => x.ms).sort((a, b) => a - b);
  const avgLatencyMs = timed.length ? Math.round(timed.reduce((a, b) => a + b, 0) / timed.length) : null;
  const p50LatencyMs = percentile(timed, 50);
  const p95LatencyMs = percentile(timed, 95);
  const latest = samples.length ? samples[samples.length - 1] : null;
  return {
    id: c.id,
    label: c.label,
    status: latest ? latest.s : 'unknown',
    lastLatencyMs: latest ? latest.ms : null,
    avgLatencyMs,
    p50LatencyMs,
    p95LatencyMs,
    uptimePct,
    samples,
  };
}

function start({ dataDir, dbBackend, getStorageHealth, getFleetHealth }) {
  loadHistory(dataDir);

  async function runProbe() {
    if (probing) return;
    probing = true;
    try {
      record('hub', 'up', 1, 'Running');

      const dbRes = await probeDatabase({ dbBackend });
      record('database', dbRes.status, dbRes.ms, dbRes.detail);

      try {
        const st = getStorageHealth ? getStorageHealth() : null;
        if (st && st.total > 0) {
          const status = st.healthy >= st.total ? 'up' : (st.healthy > 0 ? 'degraded' : 'down');
          record('storage', status, null, `${st.healthy}/${st.total} healthy`);
        } else {
          record('storage', 'up', null, 'OK');
        }
      } catch {
        record('storage', 'degraded', null, 'Probe failed');
      }

      try {
        const fl = getFleetHealth ? await getFleetHealth() : null;
        if (fl && fl.total > 0) {
          const status = fl.up >= fl.total ? 'up' : (fl.up > 0 ? 'degraded' : 'down');
          record('fleet', status, null, `${fl.up}/${fl.total} online`);
        } else {
          record('fleet', 'up', null, 'Standalone');
        }
      } catch {
        record('fleet', 'degraded', null, 'Unavailable');
      }

      saveHistory();
    } finally {
      probing = false;
    }
  }

  runProbe();
  timer = setInterval(runProbe, INTERVAL_SEC * 1000);
  if (typeof timer.unref === 'function') timer.unref();
}

function snapshot() {
  return {
    intervalSec: INTERVAL_SEC,
    maxSamples: MAX_SAMPLES,
    uptimeSeconds: Math.floor(process.uptime()),
    components: COMPONENTS.map(summarizeComponent),
    incidents: incidents.slice().reverse(),
  };
}

function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = { start, stop, snapshot };
