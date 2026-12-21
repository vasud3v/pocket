# catbox-fleet

Consolidated MewPocket fleet: Supabase host + hub bot + 5 spoke bots in ONE
repo, one dispatch, 7 matrix legs.

- `.github/workflows/catbox-fleet.yml` — 7-leg matrix session workflow.
  Dispatch input `roles` selects legs: `["supabase","hub","spoke-3"]` runs
  only those; default runs all 7.
- `.github/workflows/watchdog.yml` — job-aware watchdog: inspects the latest
  fleet run per JOB and re-dispatches only dead legs.
- `.github/workflows/catbox-db-admin.yml`, `purge-cdn.yml`, `deploy-pages.yml`
  — manual ops workflows (secrets prefixed `HUB_`).
- The Telegram cold archive runs INSIDE the hub leg (`scripts/archive-session.js`,
  started by the hub keepalive step). It needs no workflow, runner or chain of
  its own: it loops while the hub session lives and logs as `[archive]`.
- `/` — bot codebase (hub + spokes share one checkout).
- `/supabase/` — self-hosted Supabase stack (ex Supabase-Actions repo root).

Secret naming: `SUPA_*` (supabase leg), `HUB_*` (hub), `S1_*`..`S5_*` (spokes).
Each leg's concurrency group is `session-<grp>`, so a dead spoke re-runs
without touching the others.

THIS REPO IS PRIVATE — several legacy workflow steps carry inline credentials
(carried over verbatim from the old repos). Do not make it public.
