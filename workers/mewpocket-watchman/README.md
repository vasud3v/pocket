# MewPocket Watchman

An always-on Cloudflare Worker (cron, every minute) that keeps the stack alive
without a human: it probes the hub API and the Supabase tunnel, and dispatches
the owning GitHub Actions workflow the moment a service is down with no run
already active or queued.

Deployed at: `https://mewpocket-watchman.mewpocketbackend.workers.dev`
(Cron: `* * * * *` · KV state namespace: `WATCHMAN_STATE`)

## What it does each tick

1. Probes `api.mew-pocket.de5.net/api/config` and `supabase.mew-pocket.de5.net/auth/v1/health`
   (any HTTP response below 500 counts as alive — 401s included; 530/5xx or a
   network error means down).
2. **Supabase down** → dispatch `Supabase-Actions/supabase-host.yml` (unless a
   run is already active/queued, the flap-backoff window is open, or another
   tick holds the dispatch lock).
3. **Hub down** → dispatch `catbox-bot/catbox-bot.yml`, but only once Supabase
   is up or already being revived, so the hub's 5-retry session chain is never
   burned against a dead metadata backend.
4. **Hub up, fewer than `SPOKE_MIN_HEALTHY` nodes heartbeating** → revive each
   dead spoke node with its own matrix run of `catbox-spokes.yml` in the hub
   repo (`inputs.bots=<node>`). A run counts as active for a node only when its
   display title covers that node, so reviving one dead spoke is never blocked
   by the other spokes' healthy sessions. Uploads fall back to hub-local bots
   meanwhile, so this is capacity recovery, not outage repair.
5. **Telegram cold archive idle** (no `catbox-archive.yml` run active/queued
   while Supabase is up) → dispatch `catbox-archive.yml` with `chain=1`, so a
   broken session chain (crashed runner, cancelled run, manual one-off) heals
   itself and automatic backups resume within a few minutes. For the archive
   workflow a queued run counts as active regardless of age: its concurrency
   group serializes sessions, so a long queue wait is the chain waiting its
   turn, and dispatching a duplicate would only queue behind it.

## Guarantees and limits

- Never fights the workflows' own self-chains: it dispatches only when **no**
  run is `queued`/`in_progress`.
- Flap protection: per-service `MIN_DISPATCH_INTERVAL_MS` (default 10 min)
  between dispatch attempts, plus a KV dispatch lock with re-check.
- GitHub 401/403 (expired PAT / rate limit) → one-hour backoff + alert instead
  of hammering the API every minute.
- KV free tier allows 1,000 writes/day → state is written only on up/down
  transitions and actual dispatches.
- Alerts (down/recovered/dispatch/failed dispatch) go to `ALERT_WEBHOOK_URL`
  (Discord-style `{content}`) when configured.

## Operations

```bash
# Liveness (no token needed)
curl https://mewpocket-watchman.mewpocketbackend.workers.dev/__watchman/health

# Force a tick now and see the full report (token required)
curl -X POST -H "X-Watchman-Token: $TOKEN" \
  https://mewpocket-watchman.mewpocketbackend.workers.dev/__watchman/trigger

# Inspect persisted state
curl -H "X-Watchman-Token: $TOKEN" \
  https://mewpocket-watchman.mewpocketbackend.workers.dev/__watchman/status
```

The watchman token is stored in `%APPDATA%\mewpocket-watchman-token.txt`
locally and as the `WATCHMAN_TOKEN` Worker secret. `GH_TOKEN` is the GitHub
PAT (needs `actions:write` on the fleet repos). Deploy changes with
`npx wrangler deploy` from this directory (wrangler OAuth on this machine is
already logged in; set `XDG_CONFIG_HOME=%APPDATA%/xdg.config`).
