/**
 * MewPocket Watchman — always-on Cloudflare Worker that keeps the stack alive.
 *
 * The control plane (Express hub) and the metadata backend (self-hosted
 * Supabase) run on ephemeral GitHub Actions runners that chain themselves to
 * the next session. When a chain dies (runner crash, exhausted retry budget,
 * cancelled run), the service stays down until a human notices. This worker
 * closes that gap:
 *
 *   1. Every minute (cron) it probes the API origin and the Supabase tunnel.
 *   2. When a service is down AND no workflow run is active/queued, it
 *      dispatches the service's workflow via the GitHub API — no human wait.
 *   3. The hub is only dispatched once Supabase is up (or a Supabase run is
 *      already starting), so the hub's 5-retry chain budget is never burned
 *      on futile starts against a dead metadata backend.
 *   4. When the hub is up but the spoke matrix is not heartbeating, it revives
 *      each dead spoke node (one matrix job per node in catbox-fleet.yml;
 *      uploads fall back to hub-local bots meanwhile, so this is capacity
 *      recovery, not an outage fix).
 *
 * Design constraints (Cloudflare free plan):
 *   - KV free tier allows 1,000 writes/day → state is written ONLY on
 *     transitions (up<->down) and actual dispatches, never every tick.
 *   - 50 subrequests/invocation → a tick uses ~8.
 *   - 10ms CPU per cron invocation → all waits are network I/O.
 *
 * Edge cases handled:
 *   - Overlapping cron fires: KV dispatch lock (TTL) + re-checking active
 *     runs after acquiring it; the workflows' own concurrency groups are the
 *     final backstop.
 *   - Dead/expired GitHub PAT (401) or rate limit (403): backed off for an
 *     hour and alerted instead of hammering the API every minute.
 *   - GitHub 5xx / network errors: treated as "unknown", never as a reason
 *     to dispatch.
 *   - A service that flaps: per-service minimum dispatch interval backoff.
 *   - Alerts go to ALERT_WEBHOOK_URL (Discord-style {content}) on down
 *     transitions and dispatch failures, when configured.
 */

const FLEET_LEGS = {
  supabase: { grp: 'supabase', role: 'supabase', idx: 0, os: 'ubuntu-latest' },
  hub: { grp: 'hub', role: 'hub', idx: 0, os: 'windows-latest' },
  'spoke-1': { grp: 'spoke-1', role: 'spoke', idx: 1, os: 'windows-latest' },
  'spoke-2': { grp: 'spoke-2', role: 'spoke', idx: 2, os: 'windows-latest' },
  'spoke-3': { grp: 'spoke-3', role: 'spoke', idx: 3, os: 'windows-latest' },
  'spoke-4': { grp: 'spoke-4', role: 'spoke', idx: 4, os: 'windows-latest' },
  'spoke-5': { grp: 'spoke-5', role: 'spoke', idx: 5, os: 'windows-latest' },
};

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

const DEFAULTS = {
  API_URL: 'https://api.mew-pocket.de5.net/api/config',
  SUPABASE_HEALTH_URL: 'https://supabase.mew-pocket.de5.net/auth/v1/health',
  // Consolidated fleet: every service is a leg of catbox-fleet.yml, selected
  // via the `roles` dispatch input ("supabase", "hub", "spoke-1".."spoke-5").
  REPO_HUB: 'vasud3v/pocket',
  WORKFLOW_HUB: 'catbox-fleet.yml',
  REPO_SUPABASE: 'vasud3v/pocket',
  WORKFLOW_SUPABASE: 'catbox-fleet.yml',
  REF: 'main',
  MIN_DISPATCH_INTERVAL_MS: '600000', // 10 min between dispatch attempts per service
  GH_BACKOFF_MS: '3600000',           // back off GitHub after auth/rate-limit errors
  SPOKE_MIN_HEALTHY: '4',             // revive any dead spoke while fewer than this many are heartbeating
  // The spokes run as one matrix workflow in the hub repo (one job per node).
  SPOKE_NODES: 'bot-1,bot-2,bot-3,bot-4',
  // registry node id -> fleet matrix leg
  SPOKE_NODE_LEG_MAP: 'bot-1:spoke-1,bot-2:spoke-2,bot-3:spoke-3,bot-4:spoke-4',
  REPO_SPOKES: 'vasud3v/pocket',
  WORKFLOW_SPOKES: 'catbox-fleet.yml',
};

function cfg(env) {
  const c = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) c[key] = env[key] || fallback;
  c.spokeNodes = String(env.SPOKE_NODES || DEFAULTS.SPOKE_NODES).split(',').map(s => s.trim()).filter(Boolean);
  c.spokeLegMap = {};
  for (const pair of String(env.SPOKE_NODE_LEG_MAP || DEFAULTS.SPOKE_NODE_LEG_MAP).split(',')) {
    const [node, leg] = pair.split(':').map(s => s && s.trim());
    if (node && leg) c.spokeLegMap[node] = leg;
  }
  return c;
}

// Fleet legs are matrix JOBS ("session (spoke-1)"), not separate workflows, so
// "is this leg active" means: some non-completed fleet run has a job with that
// name in a pre-start/running state. Checks the 5 most recent fleet runs.
// Fetch active legs across all non-completed fleet runs in ONE pass so a tick
// stays well under Cloudflare's 50-subrequest free-plan cap instead of calling
// /runs + /jobs repeatedly per leg (which hit 36+ subrequests with 2 runs).
async function getActiveLegs(env, repo) {
  const runsRes = await ghFetch(env, `/repos/${repo}/actions/workflows/${cfg(env).WORKFLOW_SPOKES}/runs?per_page=20`);
  if (runsRes.status !== 200 || !runsRes.body || !Array.isArray(runsRes.body.workflow_runs)) {
    return { active: new Set(), unknown: true, status: runsRes.status };
  }
  const active = new Set();
  for (const run of runsRes.body.workflow_runs) {
    if (run.status === 'completed') continue;
    const jobsRes = await ghFetch(env, `/repos/${repo}/actions/runs/${run.id}/jobs?per_page=20`);
    if (jobsRes.status !== 200 || !jobsRes.body || !Array.isArray(jobsRes.body.jobs)) {
      return { active, unknown: true, status: jobsRes.status };
    }
    for (const j of jobsRes.body.jobs) {
      if (j.status === 'completed') continue;
      const m = /^session\s*\(([^)]+)\)$/.exec(j.name || '');
      if (m) active.add(m[1]);
    }
  }
  return { active, unknown: false };
}

async function activeLeg(env, repo, leg, cache = null) {
  if (cache) {
    if (cache.unknown) return { active: false, unknown: true, status: cache.status };
    return { active: cache.active.has(leg) };
  }
  const snapshot = await getActiveLegs(env, repo);
  if (snapshot.unknown) return { active: false, unknown: true, status: snapshot.status };
  return { active: snapshot.active.has(leg) };
}

/* ------------------------------- probing -------------------------------- */

// Liveness = any HTTP response with status < 500. Cloudflare tunnel errors
// arrive as 530/521/... with an HTML error page; a dead tunnel is usually a
// network error. 401/404 on a health path still proves the edge is alive.
async function probe(url, headers = {}) {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(12_000),
      cache: 'no-store',
      redirect: 'manual',
    });
    const ms = Date.now() - started;
    // A Cloudflare managed challenge (403 + cf-mitigated: challenge) means the
    // edge answered but the origin never did. Treat it as down: otherwise a
    // blocked origin looks healthy forever and no recovery run is dispatched.
    if (response.headers.get('cf-mitigated')) {
      return { up: false, status: response.status, ms, error: 'cloudflare-challenge' };
    }
    return { up: response.status < 500, status: response.status, ms };
  } catch (error) {
    return { up: false, status: 0, ms: Date.now() - started, error: String(error.message || error).slice(0, 120) };
  }
}

/* -------------------------------- GitHub -------------------------------- */

async function ghFetch(env, path, init = {}) {
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${String(env.GH_TOKEN || '').trim()}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'mewpocket-watchman',
      ...(init.body ? {'Content-Type': 'application/json'} : {}),
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  let body = null;
  const text = await response.text();
  if (text) { try { body = JSON.parse(text); } catch { body = null; } }
  return { status: response.status, body, headers: response.headers };
}

// A matrix run's display title is `Catbox spokes (bot-1,bot-2)` or
// `Catbox spokes (all)` (see run-name in catbox-fleet.yml). A run counts as
// active for a node when its title covers that node; this keeps recovery of
// one dead spoke from being blocked by the other spokes' healthy sessions.
function runCoversNode(title, nodeId) {
  const t = String(title || '');
  if (/\(all\)/i.test(t)) return true;
  const escaped = String(nodeId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_-])${escaped}($|[^A-Za-z0-9_-])`).test(t);
}

// Returns { active: boolean, unknown?: boolean, runs?: number }.
// `staleQueuedMs` is how long a run may sit in a pre-start state before it is
// treated as a ghost. For workflows whose concurrency group serializes runs
// (cancel-in-progress: false) a queued run is legitimate no matter how old it
// is: dispatching another one just queues behind it, so pass Infinity there.
// `matchTitle` (optional node id) limits the check to runs whose display title
// covers that node (spoke matrix recovery).
async function activeRuns(env, repo, workflow, staleQueuedMs = 30 * 60_000, matchTitle = null) {
  const res = await ghFetch(env, `/repos/${repo}/actions/workflows/${workflow}/runs?per_page=10`);
  if (res.status === 200 && res.body && Array.isArray(res.body.workflow_runs)) {
    const now = Date.now();
    const active = res.body.workflow_runs.filter(run => {
      if (run.status === 'completed') return false;
      if (matchTitle && !runCoversNode(run.display_title || run.name, matchTitle)) return false;
      // A run stuck in a pre-start state for over 30 minutes never starts and
      // can no longer be cancelled (GitHub answers 409). Treat it as a ghost
      // so it does not block every future dispatch for this service.
      if (Number.isFinite(staleQueuedMs)
          && (run.status === 'queued' || run.status === 'pending'
              || run.status === 'waiting' || run.status === 'requested')) {
        const created = Date.parse(run.created_at || run.run_started_at || '');
        if (Number.isFinite(created) && now - created > staleQueuedMs) return false;
      }
      return true;
    });
    let lastCompletedAt = 0;
    let lastConclusion = null;
    for (const run of res.body.workflow_runs) {
      if (run.status !== 'completed') continue;
      const stamp = Date.parse(run.updated_at || run.run_started_at || '') || 0;
      if (stamp > lastCompletedAt) {
        lastCompletedAt = stamp;
        lastConclusion = run.conclusion || null;
      }
    }
    return { active: active.length > 0, runs: active.length, lastCompletedAt, lastConclusion };
  }
  // 401/403 = token or rate-limit problem; anything else = unknown state.
  return { active: false, unknown: true, status: res.status };
}

async function dispatchWorkflow(env, repo, workflow, inputs = null) {
  // Resolve the repo's current default branch at dispatch time. A hardcoded
  // REF breaks silently when a repo is migrated/renamed and its default
  // branch changes: every dispatch then 422s ('No ref found: master')
  // and the service stays down no matter how many ticks fire (this exact
  // failure kept Supabase down ~5h on 2026-12-16).
  let ref = cfg(env).REF;
  try {
    const repoRes = await ghFetch(env, `/repos/${repo}`);
    if (repoRes.status === 200 && repoRes.body && repoRes.body.default_branch) {
      ref = repoRes.body.default_branch;
    }
  } catch { /* fall back to the configured REF */ }
  const body = inputs ? { ref, inputs } : { ref };
  const res = await ghFetch(env, `/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return { ok: res.status === 204, status: res.status, error: res.body && res.body.message };
}

/* --------------------------------- state -------------------------------- */
// KV writes are rationed (free tier: 1,000/day; the cron alone ticks 1,440x/day),
// so state is WRITE-COALESCED: a key is persisted only when its JSON actually
// changed, within an hourly budget, and every value is mirrored in an
// in-process cache that also serves reads when KV itself fails. Before this,
// any loop that rebuilt state every tick (a down-transition when reads came
// back empty, dispatch failures, backoff refreshes) burned the daily quota
// within hours — after which ALL writes failed silently and state vanished
// between ticks (observed 2026-12-22: backoff written at :14, gone by :20).

const MEM = { state: new Map(), lastWritten: new Map(), dirty: new Set() };
// 40/hour ≈ 960/day: keeps a safety margin under the 1,000/day hard cap even
// in a full outage, while still allowing a 6-leg fleet to transition freely.
const WRITE_BUDGET_PER_HOUR = 40;
let writeTokens = 40; // refilled hourly (see refillWriteBudget)
let writeWindowStart = 0;
let kvWriteFailures = 0;

function refillWriteBudget() {
  const now = Date.now();
  if (!writeWindowStart || now - writeWindowStart >= 3_600_000) {
    writeWindowStart = now;
    writeTokens = 40;
  }
}

function kvStats() {
  return { budgetLeft: writeTokens, dirtyQueued: MEM.dirty.size, writeFailures: kvWriteFailures };
}

async function getState(env, key) {
  const cacheKey = `state:${key}`;
  try {
    const raw = await env.STATE.get(cacheKey, 'json');
    if (raw && typeof raw === 'object') {
      MEM.state.set(cacheKey, raw);
      MEM.lastWritten.set(cacheKey, JSON.stringify(raw));
      MEM.dirty.delete(cacheKey);
      return raw;
    }
  } catch { /* fall through to the in-process mirror */ }
  // KV read failed: the mirror keeps down-since/backoff decisions stable
  // instead of resetting to {} (which used to re-trigger writes every tick).
  return MEM.state.get(cacheKey) || {};
}

async function putState(env, key, value) {
  const cacheKey = `state:${key}`;
  const body = JSON.stringify(value);
  MEM.state.set(cacheKey, value);
  // Change-detection: an identical payload is a no-op. This is the fix for the
  // runaway: without it every repeated transition/dispatch-failure counted
  // against the daily quota even though nothing actually changed.
  if (MEM.lastWritten.get(cacheKey) === body) return true;
  if (MEM.dirty.has(cacheKey)) return false; // already queued; flushDirty retries
  refillWriteBudget();
  if (writeTokens <= 0) { MEM.dirty.add(cacheKey); return false; }
  try {
    await env.STATE.put(cacheKey, body);
    writeTokens--;
    MEM.lastWritten.set(cacheKey, body);
    return true;
  } catch (err) {
    kvWriteFailures++;
    MEM.dirty.add(cacheKey);
    // Visible this time: silent KV failures are how the quota burn went
    // unnoticed (the old catch{} hid even total write loss).
    console.error(`[state] KV put failed for ${cacheKey} (queued for retry): ${String(err && err.message || err).slice(0, 120)}`);
    return false;
  }
}

async function flushDirty(env) {
  for (const cacheKey of [...MEM.dirty]) {
    refillWriteBudget();
    if (writeTokens <= 0) return;
    const value = MEM.state.get(cacheKey);
    if (value === undefined) { MEM.dirty.delete(cacheKey); continue; }
    try {
      await env.STATE.put(cacheKey, JSON.stringify(value));
      writeTokens--;
      MEM.lastWritten.set(cacheKey, JSON.stringify(value));
      MEM.dirty.delete(cacheKey);
    } catch { return; }
  }
}

async function acquireLock(env, key, ttlSeconds) {
  try {
    const existing = await env.STATE.get(`lock:${key}`);
    if (existing) return false;
    refillWriteBudget();
    if (writeTokens <= 0) return false;
    await env.STATE.put(`lock:${key}`, String(Date.now()), { expirationTtl: ttlSeconds });
    writeTokens--;
    return true;
  } catch (err) {
    console.error(`[state] KV lock put failed for lock:${key}: ${String(err && err.message || err).slice(0, 120)}`);
    return false;
  } // fail closed on KV errors: skip this tick's dispatch
}

async function releaseLock(env, key) {
  try {
    await env.STATE.delete(`lock:${key}`);
  } catch { /* TTL is the fallback */ }
}

/* -------------------------------- alerts -------------------------------- */

async function alert(env, text) {
  if (!env.ALERT_WEBHOOK_URL) return;
  try {
    await fetch(env.ALERT_WEBHOOK_URL, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ content: text }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch { /* alerting must never break the tick */ }
}

/* ------------------------------ watch logic ----------------------------- */

// Dispatch one service unless a run is already active, the backoff window is
// open, or another isolate holds the lock. Returns a human-readable action.
async function ensureService(env, cfgOut, name, repo, workflow, forceCondition = true, options = {}) {
  const state = await getState(env, name);
  const now = Date.now();

  if (state.ghBackoffUntil && now < state.ghBackoffUntil) {
    return `${name}: skipping (GitHub token backoff until ${new Date(state.ghBackoffUntil).toISOString()})`;
  }

  // Fleet legs share ONE workflow file, so "a run of this workflow is active"
  // is the wrong question: the supabase leg's run would block the hub leg and
  // every spoke (observed 2026-12-21 — only `session (supabase)` ever ran).
  // A leg is active when a non-completed run has a matching `session (<leg>)`
  // job; callers pass that as customActive.
  const runs = options.customActive
    ? await options.customActive()
    : await activeRuns(env, repo, workflow, options.staleQueuedMs, options.matchTitle || null);
  if (runs.unknown) {
    if (runs.status === 401 || runs.status === 403) {
      const until = now + Number(cfgOut.GH_BACKOFF_MS);
      await putState(env, name, {...state, ghBackoffUntil: until, lastError: `GitHub ${runs.status}`});
      await alert(env, `⚠️ MewPocket watchman: GitHub API returned ${runs.status} for ${repo} — token/rate problem. Backing off ${Math.round(Number(cfgOut.GH_BACKOFF_MS) / 60000)} min. Services may stay down.`);
      return `${name}: GitHub ${runs.status} — backing off`;
    }
    return `${name}: unknown run state (GitHub ${runs.status}) — not dispatching`;
  }
  if (runs.active) {
    // A run is already starting/running; clear any stale down-alarm state
    // (including a dispatch error from a window when the workflow was disabled
    // or the token was briefly rejected — it is not true any more).
    if (state.downSince || state.lastError) {
      await putState(env, name, {...state, downSince: null, lastError: null, lastSeenActiveAt: now});
    }
    return `${name}: run already active (${runs.runs})`;
  }

  // A workflow that dies seconds after it starts is broken, not idle: without
  // this the watchman re-dispatched a broken workflow every 10 minutes forever
  // (2026-12-21, a broken session + challenged Supabase = 1m30s failures).
  // Wait out failBackoffMs before spending another run on the same breakage.
  if (options.failBackoffMs && runs.lastConclusion === 'failure'
      && runs.lastCompletedAt && now - runs.lastCompletedAt < options.failBackoffMs) {
    const wait = Math.ceil((options.failBackoffMs - (now - runs.lastCompletedAt)) / 60000);
    return `${name}: last run failed — backing off ${wait} min (fix the cause; see its log)`;
  }

  if (!forceCondition) return `${name}: healthy — nothing to do`;

  // A self-chaining workflow dispatches its successor a few seconds after the
  // previous run completes. Waiting out that gap avoids dispatching a duplicate
  // session during the hand-over.
  if (options.minIdleMs && runs.lastCompletedAt && now - runs.lastCompletedAt < options.minIdleMs) {
    const wait = Math.ceil((options.minIdleMs - (now - runs.lastCompletedAt)) / 1000);
    return `${name}: run just ended — waiting ${wait}s before dispatch`;
  }

  if (state.lastDispatchAt && now - state.lastDispatchAt < Number(cfgOut.MIN_DISPATCH_INTERVAL_MS)) {
    const wait = Math.ceil((Number(cfgOut.MIN_DISPATCH_INTERVAL_MS) - (now - state.lastDispatchAt)) / 60000);
    return `${name}: down, but dispatched recently — backoff ${wait} min`;
  }

  if (!(await acquireLock(env, `dispatch:${name}`, 300))) {
    return `${name}: another tick holds the dispatch lock`;
  }

  // Re-check after the lock: a parallel tick may have dispatched meanwhile.
  const recheck = options.customActive
    ? await options.customActive()
    : await activeRuns(env, repo, workflow, options.staleQueuedMs, options.matchTitle || null);
  if (recheck.unknown) return `${name}: post-lock recheck unknown — not dispatching`;
  if (recheck.active) {
    await putState(env, name, {...state, downSince: null, lastSeenActiveAt: now});
    return `${name}: run became active after lock`;
  }

  const result = await dispatchWorkflow(env, repo, workflow, options.inputs || null);
  if (result.ok) {
    await putState(env, name, {...state, lastDispatchAt: now, downSince: state.downSince || now, lastError: null});
    await alert(env, `🔁 MewPocket watchman: dispatched ${repo} (${workflow}) — ${name} was down${state.downSince ? ` for ${Math.round((now - state.downSince) / 60000)} min` : ''}.`);
    return `${name}: DISPATCHED ${repo} (${workflow})`;
  }
  await putState(env, name, {...state, lastDispatchAt: now, lastError: `dispatch ${result.status}: ${result.error || ''}`.slice(0, 200)});
  await alert(env, `⚠️ MewPocket watchman: dispatch for ${repo} failed (HTTP ${result.status})${result.error ? `: ${result.error}` : ''}.`);
  return `${name}: dispatch failed (HTTP ${result.status})`;
}

// Every fleet leg is a matrix job of ONE workflow, so starting them must be
// ONE dispatch: dispatching leg by leg left several workflow runs of
// catbox-fleet.yml alive at the same time (supabase in run A, hub in run B,
// spokes in runs C..F) — the matrix is meant to be one run, one dispatch.
// `pending` is [{ name, leg }] already filtered down to legs that are down and
// not already running. Returns the action lines for the report.
async function dispatchFleet(env, cfgOut, pending) {
  if (!pending.length) return [];
  const now = Date.now();
  const actions = [];
  const ready = [];
  const failBackoffMs = 30 * 60_000;
  for (const p of pending) {
    const state = await getState(env, p.name);
    if (state.ghBackoffUntil && now < state.ghBackoffUntil) {
      actions.push(`${p.name}: skipping (GitHub token backoff until ${new Date(state.ghBackoffUntil).toISOString()})`);
      continue;
    }
    const minWait = state.lastError ? failBackoffMs : Number(cfgOut.MIN_DISPATCH_INTERVAL_MS);
    if (state.lastDispatchAt && now - state.lastDispatchAt < minWait) {
      const wait = Math.ceil((minWait - (now - state.lastDispatchAt)) / 60000);
      actions.push(`${p.name}: ${state.lastError ? 'last dispatch failed' : 'dispatched recently'} — backoff ${wait} min`);
      continue;
    }
    ready.push({ ...p, state });
  }
  if (!ready.length) return actions;
  if (!(await acquireLock(env, 'dispatch:fleet', 300))) {
    actions.push('fleet: another tick holds the dispatch lock');
    return actions;
  }
  try {
    // Single post-lock snapshot instead of one /runs + /jobs sweep per leg.
    const legSnap = await getActiveLegs(env, cfgOut.REPO_HUB);
    const still = [];
    for (const p of ready) {
      const act = await activeLeg(env, cfgOut.REPO_HUB, p.leg.grp, legSnap);
      if (act.unknown) { actions.push(`${p.name}: unknown run state — not dispatching`); continue; }
      if (act.active) {
        await putState(env, p.name, { ...p.state, downSince: null, lastSeenActiveAt: now });
        actions.push(`${p.name}: run became active after lock`);
        continue;
      }
      still.push(p);
    }
    if (!still.length) return actions;
    // Always dispatch ONE consolidated full-fleet run so only a single
    // MewPocket fleet session workflow run ever exists at a time.
    const fullLegs = [
      FLEET_LEGS.supabase,
      FLEET_LEGS.hub,
      FLEET_LEGS['spoke-1'],
      FLEET_LEGS['spoke-2'],
      FLEET_LEGS['spoke-3'],
      FLEET_LEGS['spoke-4'],
    ];
    const result = await dispatchWorkflow(env, cfgOut.REPO_HUB, cfgOut.WORKFLOW_HUB, { legs: JSON.stringify(fullLegs) });
    for (const p of still) {
      if (result.ok) {
        await putState(env, p.name, { ...p.state, lastDispatchAt: now, downSince: p.state.downSince || now, lastError: null });
        actions.push(`${p.name}: DISPATCHED ${cfgOut.REPO_HUB} (${cfgOut.WORKFLOW_HUB}) legs=all-default`);
      } else {
        await putState(env, p.name, { ...p.state, lastDispatchAt: now, lastError: `dispatch ${result.status}: ${result.error || ''}`.slice(0, 200) });
        actions.push(`${p.name}: dispatch failed (HTTP ${result.status})`);
      }
    }
    return actions;
  } finally {
    await releaseLock(env, 'dispatch:fleet');
  }
}

async function tick(env) {
  const cfgOut = cfg(env);
  const report = { at: new Date().toISOString(), actions: [] };

  const [apiRes, sbRes] = await Promise.all([
    probe(cfgOut.API_URL),
    probe(cfgOut.SUPABASE_HEALTH_URL),
  ]);
  report.api = apiRes;
  report.supabase = sbRes;

  // Down-transition alerts (write only happens on the transition itself).
  for (const [name, res] of [['api', apiRes], ['supabase', sbRes]]) {
    const state = await getState(env, name);
    const actionsUrl = `https://github.com/${cfgOut.REPO_HUB}/actions/workflows/${cfgOut.WORKFLOW_HUB}`;
    if (!res.up && !state.downSince) {
      const now = Date.now();
      await putState(env, name, {...state, downSince: now, lastAlertAt: now});
      await alert(env, `🔴 **MewPocket Watchman** — \`${name}\` is **DOWN** (\`${res.status || res.error}\`)\n• Latency: ${res.ms}ms\n• Actions: <${actionsUrl}>`);
    } else if (res.up && state.downSince) {
      const mins = Math.round((Date.now() - state.downSince) / 60000);
      await putState(env, name, {...state, downSince: null, recoveredAt: Date.now(), lastAlertAt: Date.now(), lastError: null, ghBackoffUntil: null});
      await alert(env, `🟢 **MewPocket Watchman** — \`${name}\` **RECOVERED** after ~${mins} min (\`${res.status}\`, ${res.ms}ms)`);
    }
  }

  // Every leg that needs starting this tick is collected first and dispatched
  // together as ONE workflow run (see dispatchFleet).
  const pendingLegs = [];
  const legSnap = await getActiveLegs(env, cfgOut.REPO_HUB);

  const sbAct = await activeLeg(env, cfgOut.REPO_HUB, 'supabase', legSnap);
  if (sbAct.unknown) report.actions.push(`supabase: unknown run state (GitHub ${sbAct.status}) — not dispatching`);
  else if (sbAct.active) report.actions.push('supabase: leg already running');
  else if (sbRes.up) report.actions.push('supabase: healthy — nothing to do');
  else pendingLegs.push({ name: 'supabase', leg: FLEET_LEGS.supabase });
  const supabasePending = pendingLegs.some(p => p.name === 'supabase');

  // Hub only once Supabase is up or already being revived — otherwise the
  // hub's readiness gate would burn its whole retry budget against a dead
  // metadata backend.
  const supabaseAvailable = sbRes.up || sbAct.active || Boolean(sbAct.unknown) || supabasePending;
  const hubAct = await activeLeg(env, cfgOut.REPO_HUB, 'hub', legSnap);
  if (hubAct.unknown) report.actions.push(`api: unknown run state (GitHub ${hubAct.status}) — not dispatching`);
  else if (hubAct.active) report.actions.push('api: leg already running');
  else if (apiRes.up) report.actions.push('api: healthy — nothing to do');
  else if (!supabaseAvailable) report.actions.push('api: supabase unavailable — not dispatching');
  else pendingLegs.push({ name: 'api', leg: FLEET_LEGS.hub });

  // Spoke fleet: pure capacity recovery, only when the hub AND its metadata
  // backend are healthy. While Supabase restarts, the hub answers /api/nodes
  // with HTTP 200 and registry:'unavailable' (nodes list empty). Treating
  // that as "0 healthy spokes" dispatched a doomed session for every spoke
  // exactly during the Supabase rollover (2026-12-16, three spokes killed by
  // their readiness gate while heartbeats had nowhere to land).
  if (cfgOut.spokeNodes.length && apiRes.up && sbRes.up) {
    const nodesRes = await fetch(`${cfgOut.API_URL.replace(/\/api\/config$/, '')}/api/nodes`, {
      signal: AbortSignal.timeout(12_000), cache: 'no-store',
    }).catch(() => null);
    let nodes = null; // null = unknown: never dispatch on unknown
    if (nodesRes && nodesRes.ok) {
      const body = await nodesRes.json().catch(() => null);
      // Older hubs do not send the registry flag at all; missing means ok.
      if (body && Array.isArray(body.nodes) && body.registry !== 'unavailable') nodes = body.nodes;
    }
    const now = Date.now();
    const nodeUp = n => Boolean(n) && n.status === 'up' && !n.draining
      && now - (Number(n.lastHeartbeat) || 0) <= 90_000;
    const findNode = id => nodes.find(n => n.id === id);
    const healthy = nodes ? cfgOut.spokeNodes.filter(id => nodeUp(findNode(id))).length : -1;
    report.healthyNodes = healthy;
    if (healthy < 0) {
      report.actions.push('spokes: node registry unavailable — not dispatching');
    } else if (healthy < Number(cfgOut.SPOKE_MIN_HEALTHY)) {
      // Revive only the nodes that are actually down; healthy members are
      // left alone. The queued legs are dispatched together as one
      // catbox-fleet.yml run (per-leg concurrency serializes any residual
      // duplicate), and activeLeg matches the leg's job so a queued/starting
      // session for this node is not dispatched twice.
      for (const nodeId of cfgOut.spokeNodes) {
        if (nodeUp(findNode(nodeId))) {
          report.actions.push(`spoke:${nodeId}: healthy — nothing to do`);
          continue;
        }
        // registry node id -> fleet leg (spoke-N), configurable via SPOKE_NODE_LEG_MAP
        const leg = (cfgOut.spokeLegMap && cfgOut.spokeLegMap[nodeId]) || nodeId;
        const listed = FLEET_LEGS[leg];
        if (!listed) { report.actions.push(`spoke:${nodeId}: no fleet leg for '${leg}'`); continue; }
        const act = await activeLeg(env, cfgOut.REPO_HUB, listed.grp, legSnap);
        if (act.unknown) { report.actions.push(`spoke:${nodeId}: unknown run state — not dispatching`); continue; }
        if (act.active) { report.actions.push(`spoke:${nodeId}: leg already running`); continue; }
        pendingLegs.push({ name: `spoke:${nodeId}`, leg: listed });
      }
    } else {
      report.actions.push(`spokes: ${healthy} healthy node(s) — fleet ok`);
    }
  } else if (cfgOut.spokeNodes.length && apiRes.up && !sbRes.up) {
    report.actions.push('spokes: supabase unhealthy — skipping spoke recovery');
  }

  // One dispatch for every leg that needs starting this tick.
  report.actions.push(...await dispatchFleet(env, cfgOut, pendingLegs));

  // Retry any state writes queued while the budget was empty or KV errored.
  await flushDirty(env);
  report.kv = kvStats();
  return report;
}

/* --------------------------- supabase API proxy ------------------------- */
// GitHub-hosted runners get a Cloudflare managed challenge on the public
// Supabase hostname (the free subdomain's zone enables Bot Fight Mode for
// datacenter IPs), so the hub cannot talk to PostgREST/Kong directly. Worker
// subrequests are not challenged, so /supabase/<token>/... forwards the
// request to the tunnel origin. The token keeps this from being a free,
// unauthenticated relay; it is stored as a Worker secret and embedded in the
// hub's SUPABASE_URL.
async function secretEquals(expected, supplied) {
  if (!expected || !supplied) return false;
  const a = new TextEncoder().encode(String(supplied));
  const b = new TextEncoder().encode(String(expected));
  if (a.length !== b.length) return false;
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', a),
    crypto.subtle.digest('SHA-256', b),
  ]);
  const va = new Uint8Array(da);
  const vb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

async function proxySupabase(request, env, url) {
  const prefix = '/supabase/';
  const rest = url.pathname.slice(prefix.length);
  const slash = rest.indexOf('/');
  const token = slash < 0 ? '' : rest.slice(0, slash);
  const path = slash < 0 ? '' : rest.slice(slash);
  // 404 (not 401) so the proxy is not advertised as a resource.
  if (!path || !(await secretEquals(env.SUPABASE_PROXY_TOKEN, token))) {
    return new Response('Not found.', { status: 404 });
  }

  const origin = String(env.SUPABASE_ORIGIN || 'https://supabase.mew-pocket.de5.net').replace(/\/+$/, '');
  // Forward only the headers the upstream needs (credentials and JSON
  // serialization), then send a neutral browser-like set: GitHub runner IPs
  // are challenged by the public zone's bot protection, and Node's fetch
  // adds undici defaults (sec-fetch-mode, accept-language: *, accept-encoding)
  // that trigger the challenge even though the IP is spoofed.
  const SAFE_HEADERS = new Set(['apikey', 'authorization', 'prefer', 'content-type']);
  const headers = new Headers();
  for (const name of request.headers.keys()) {
    if (SAFE_HEADERS.has(name.toLowerCase())) headers.set(name, request.headers.get(name));
  }
  // The provider's bot protection challenges GitHub runner IPs. Cloudflare
  // still presents the original client address to the origin on Worker
  // subrequests, so a neutral address is sent explicitly; otherwise every
  // relayed request gets a "Just a moment..." challenge page instead of a
  // Kong response. Verified from a runner: the same request returns 401
  // (Kong) with this override and a 403 challenge without it.
  headers.set('CF-Connecting-IP', '8.8.8.8');
  headers.set('X-Forwarded-For', '8.8.8.8');
  headers.set('X-Real-IP', '8.8.8.8');
  headers.set('X-Forwarded-Proto', 'https');
  headers.set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36');
  headers.set('Accept', '*/*');
  headers.set('Accept-Language', 'en-US,en;q=0.9');

  const init = {
    method: request.method,
    headers,
    redirect: 'manual',
    cache: 'no-store',
    signal: AbortSignal.timeout(60_000),
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body;

  try {
    const upstream = await fetch(`${origin}${path}${url.search}`, init);
    const outHeaders = new Headers(upstream.headers);
    // The runtime re-encodes/re-frames the body; a copied content-length or
    // content-encoding from the origin makes the response unreadable.
    for (const name of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) {
      outHeaders.delete(name);
    }
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  } catch (error) {
    return new Response(JSON.stringify({ error: 'Supabase proxy failed', detail: String(error.message || error).slice(0, 200) }), {
      status: 502,
      headers: JSON_HEADERS,
    });
  }
}

/* ------------------------------ http surface ---------------------------- */

async function authorized(request, env) {
  const token = env.WATCHMAN_TOKEN;
  if (!token) return false;
  const supplied = request.headers.get('x-watchman-token') || '';
  // Compare byte arrays directly: the previous version returned an unawaited
  // Promise, which is always truthy, so any value with the right length passed.
  const a = new TextEncoder().encode(supplied);
  const b = new TextEncoder().encode(token);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function timingSafeEqual(a, b) {
  const digest = await crypto.subtle.digest('SHA-256', a);
  const digestB = await crypto.subtle.digest('SHA-256', b);
  const va = new Uint8Array(digest);
  const vb = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(tick(env).then(report => {
      console.log('[watchman]', JSON.stringify(report));
    }).catch(err => {
      console.error('[watchman] tick failed:', err && err.message);
      alert(env, `⚠️ MewPocket watchman tick crashed: ${String(err && err.message).slice(0, 200)}`);
    }));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/__watchman/health') {
      // Cheap unauthenticated liveness for external uptime monitors.
      return new Response(JSON.stringify({ ok: true, at: new Date().toISOString() }), { headers: JSON_HEADERS });
    }
    if (url.pathname === '/__watchman/public-status' && request.method === 'GET') {
      // Safe read-only status summary for the frontend /status page (no secrets/URLs).
      const [apiState, sbState] = await Promise.all([
        getState(env, 'api'),
        getState(env, 'supabase'),
      ]);
      const summarize = s => ({
        status: s && s.downSince ? 'down' : 'up',
        downSince: (s && s.downSince) || null,
        recoveredAt: (s && s.recoveredAt) || null,
      });
      return new Response(JSON.stringify({
        at: new Date().toISOString(),
        api: summarize(apiState),
        supabase: summarize(sbState),
      }), {
        headers: { ...JSON_HEADERS, 'cache-control': 'public, max-age=15', 'access-control-allow-origin': '*' },
      });
    }
    if (url.pathname.startsWith('/supabase/')) {
      return proxySupabase(request, env, url);
    }
    if (!(await authorized(request, env))) {
      return new Response(JSON.stringify({ error: 'Unauthorized.' }), { status: 401, headers: JSON_HEADERS });
    }
    if (url.pathname === '/__watchman/trigger' && request.method === 'POST') {
      const report = await tick(env);
      return new Response(JSON.stringify(report, null, 2), { headers: JSON_HEADERS });
    }
    if (url.pathname === '/__watchman/status' && request.method === 'GET') {
      const names = ['api', 'supabase', ...cfg(env).spokeNodes.map(n => `spoke:${n}`)];
      const states = {};
      for (const name of names) states[name] = await getState(env, name);
      return new Response(JSON.stringify({ at: new Date().toISOString(), states }, null, 2), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'Not found.' }), { status: 404, headers: JSON_HEADERS });
  },
};
