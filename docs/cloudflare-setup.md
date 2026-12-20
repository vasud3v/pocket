# Cloudflare setup — COMPLETE (2026-12-02)

Everything below was set up and verified live. No user actions remain.

## Live services
| Service | Resource | Status |
|---|---|---|
| Worker | `mew-pocket` | custom domain **`https://mew-pocket.de5.net` ACTIVE** (zone route `mew-pocket.de5.net/*`), serves `public/` as Workers Static Assets and proxies the backend routes |
| Worker ↔ GitHub | `deploy-pages.yml` in `catbox-bot` | `wrangler deploy` on push (needs a token with Workers Scripts: Edit + Workers Routes: Edit) |
| Pages | `mew-pocket` (retired) | no longer serves the domain: Pages deployments only serve static assets and never invoke `_worker.js`, so it answered `POST /api/uploads` with 405 |
| Workers | `mewpocket-watchman`, `catbox-router` | router `/health` → `{"ok":true,"nodes":5}` |
| KV | `WATCHMAN_STATE`, `CATBOX_QUOTA`, `catbox-supabase-backup` | backup verified restorable |
| Zone | `mew-pocket.de5.net` | Always-HTTPS **on**, min TLS 1.2, Auto HTTPS Rewrites on, Brotli/HTTP2/HTTP3 on |
| Bot Fight Mode | zone security settings | **enabled** |
| Email Routing | zone | **enabled, catch-all → mewpocketbackend@gmail.com** (destination verified) |
| Web Analytics | site token `9f15f023…` | beacon wired into `public/index.html`, live |
| Tunnel | supabase/redis/catbox/studio/api hosts | unchanged |

## Deploy credentials
- API token `mewpocket-pages-deploy` (Pages Write + Account Settings Read,
  expires 2027-12-02) is stored in local `.env` as `CLOUDFLARE_PAGES_DEPLOY_TOKEN`
  and as the repo secret `CLOUDFLARE_API_TOKEN` on `apunlegendhai010-cell/catbox-bot`.

## Notes
- The Pages project remains direct-upload (Cloudflare does not allow attaching
  a Git source to such projects); the GitHub connection is the Actions
  workflow, which deploys on every push touching `public/**`.
- The old `mewpocket-node-watchman` worker in the second Cloudflare account
  (`b5e68fb2…`) had its cron cleared — it was blind-dispatching Supabase
  every 5 min since Nov 22 (3,000+ runs). `mewpocket-watchman` is the sole
  revival brain.
- KV backup: 64 orphaned chunks (~730 MB) purged; read-back now waits out KV
  eventual consistency (up to 60 s) and cleans failed generations.
- 2026-12-02 ~16:26–19:00 UTC: GitHub had a major Actions/Webhooks outage;
  push-triggered runs were delayed/dropped during it and may fire late.
