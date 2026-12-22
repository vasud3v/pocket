'use strict';

// Live log feed for the whole system, served by a single route (/api/logs).
//
// Every subsystem already speaks through console.log/warn/error with a
// "[tag]" prefix (derivative, hf, node, db, ...). Rather than adding a logger
// call to every module, this file hooks console once, at the very top of
// server.js — before any other require, so boot-time warnings are captured
// too — and keeps the last CAP entries in a ring buffer with sequence
// numbers. Clients poll with ?since=<seq> or hold an SSE stream open.
//
// Spokes (NODE_MODE=node) run the same hook, and their heartbeat piggybacks
// the entries produced since the previous beat (drainForHeartbeat), so the
// hub's single /api/logs route shows the whole fleet: hub entries with
// node:"hub", spoke entries tagged with their node id.

const CAP = 3000;            // entries kept in memory
const MAX_MSG = 400;         // one line is an event, not a transcript
const MAX_INGEST = 60;       // entries accepted per heartbeat, per node
const STREAM_KEEPALIVE_MS = 15 * 1000;

let seq = 0;
const ring = [];
const listeners = new Set(); // SSE subscribers: { write, timer, res }
let spokeCursor = 0;         // last seq handed to a heartbeat (spoke side)
let hookInstalled = false;

const LEVELS = { debug: 10, log: 20, info: 20, warn: 30, error: 40 };

// The "[tag]" prefix is the subsystem name the whole codebase already uses.
function srcOf(msg) {
  const m = /^\[([^\]\s]{1,32})\]/.exec(msg);
  return m ? m[1] : '';
}

function clampEntry(entry) {
  const level = LEVELS[entry.level] ? entry.level : 'log';
  return {
    seq: ++seq,
    ts: Number.isFinite(entry.ts) && entry.ts > 0 ? entry.ts : Date.now(),
    level,
    src: srcOf(entry.msg),
    node: String(entry.node || 'hub').slice(0, 40),
    msg: String(entry.msg || '').slice(0, MAX_MSG),
  };
}

function publish(entry) {
  ring.push(entry);
  if (ring.length > CAP) ring.splice(0, ring.length - CAP);
  if (listeners.size) {
    const payload = `id: ${entry.seq}\ndata: ${JSON.stringify(entry)}\n\n`;
    for (const listener of listeners) {
      try { listener.write(payload); } catch { drop(listener); }
    }
  }
  return entry;
}

function add(entry) { return publish(clampEntry(entry)); }

function matches(entry, f) {
  if (f.level && LEVELS[entry.level] < LEVELS[f.level]) return false;
  if (f.src && entry.src !== f.src) return false;
  if (f.node && entry.node !== f.node) return false;
  if (f.q && !entry.msg.toLowerCase().includes(f.q)) return false;
  return true;
}

// Snapshot for polling clients. Everything after `since`, filtered, oldest
// first, capped so one response can never be unbounded.
function recent({ since = 0, limit = 200, level = '', src = '', node = '', q = '' } = {}) {
  const from = Number.isFinite(Number(since)) ? Number(since) : 0;
  const cap = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const filter = {
    level: String(level || '').toLowerCase(),
    src: String(src || ''),
    node: String(node || ''),
    q: String(q || '').toLowerCase(),
  };
  const out = [];
  for (const entry of ring) {
    if (entry.seq <= from) continue;
    if (!matches(entry, filter)) continue;
    out.push(entry);
    if (out.length >= cap) break;
  }
  return { entries: out, cursor: seq };
}

// SSE live stream: replay matching history, then push each new entry as it
// happens. A keepalive comment every 15s keeps proxies from closing the pipe.
function subscribe(res, filter, since = 0) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const snapshot = recent({ since, limit: 1000, ...filter });
  for (const entry of snapshot.entries) {
    res.write(`id: ${entry.seq}\ndata: ${JSON.stringify(entry)}\n\n`);
  }
  let last = snapshot.cursor;
  const listener = {
    write: payload => {
      // Re-check the filter: a subscriber may only want errors, and the
      // publish path does not know each listener's filter.
      const m = /data: (\{.*\})\n/.exec(payload);
      if (m) {
        try {
          const entry = JSON.parse(m[1]);
          if (!matches(entry, filter)) return;
        } catch { /* fall through and forward */ }
      }
      last = Math.max(last, parseSeq(payload));
      res.write(payload);
    },
  };
  listeners.add(listener);
  const timer = setInterval(() => {
    try { res.write(`: keepalive ${Date.now()}\n\n`); } catch { drop(listener); }
  }, STREAM_KEEPALIVE_MS);
  // Never keep the process alive just for a keepalive tick: a leaked timer
  // must not block shutdown (tests, Ctrl-C).
  if (timer.unref) timer.unref();
  const closed = () => drop(listener);
  res.on('close', closed);
  res.on('error', closed);
  return { unsubscribe: () => { clearInterval(timer); drop(listener); } };
}

function parseSeq(payload) {
  const m = /^id: (\d+)$/m.exec(payload);
  return m ? Number(m[1]) : 0;
}

function drop(listener) {
  listeners.delete(listener);
}

// Spoke -> hub transport. Entries produced since the previous drain ride the
// existing heartbeat; a body is capped well under the hub's 16 kB JSON limit.
function drainForHeartbeat(cap = 50) {
  const out = ring
    .filter(entry => entry.seq > spokeCursor)
    .slice(0, cap)
    // 200-char lines keep 50 entries far under the hub's 16 kB heartbeat limit.
    .map(entry => ({ ts: entry.ts, lvl: entry.level === 'log' ? 'info' : entry.level, msg: entry.msg.slice(0, 200) }));
  if (ring.length) spokeCursor = ring[ring.length - 1].seq;
  return out;
}

// Hub side: fold a heartbeat's log payload into the shared ring.
function ingest(nodeId, entries) {
  if (!Array.isArray(entries)) return 0;
  let count = 0;
  for (const entry of entries.slice(0, MAX_INGEST)) {
    if (!entry || typeof entry.msg !== 'string' || !entry.msg) continue;
    add({ ts: entry.ts, level: entry.lvl || entry.level, msg: entry.msg, node: nodeId });
    count += 1;
  }
  return count;
}

// Install exactly once, as early as possible in server.js. Returns true the
// first time so the caller can log that logging started (which is itself the
// first captured entry).
function hook() {
  if (hookInstalled) return false;
  hookInstalled = true;
  const original = {
    log: console.log, info: console.info, warn: console.warn,
    error: console.error, debug: console.debug,
  };
  const wrap = level => (...args) => {
    original[level === 'info' ? 'log' : level](...args);
    const msg = args.map(a => {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(' ').replace(/\x1B\[[0-9;]*m/g, '');
    try { add({ level, msg }); } catch { /* logging must never crash the app */ }
  };
  console.log = wrap('log');
  console.info = wrap('info');
  console.warn = wrap('warn');
  console.error = wrap('error');
  console.debug = wrap('debug');
  return true;
}

function stats() {
  return { buffered: ring.length, cursor: seq, listeners: listeners.size, hooked: hookInstalled };
}

module.exports = { add, recent, subscribe, drainForHeartbeat, ingest, hook, stats, CAP, MAX_MSG };
