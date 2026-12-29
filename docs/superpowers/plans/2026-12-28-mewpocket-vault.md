# MewPocket Vault Implementation Plan

> Status: Draft for review. This plan is grounded in the code that exists in this
> checkout (paths and exports listed below). Execute it top to bottom; every task
> ends with its own test run and commit. Do not start a phase until the previous
> phase's exit criteria pass.

**Goal:** add a private, server-side "fetch and keep" area to MewPocket — the user
pastes a URL, the server downloads it into private storage, and the user can list,
stream, download, or delete it from MewPocket later. This is the put.io job, scoped
so the first release is safe, testable, and built on the existing upload/streaming
machinery instead of a second media stack.

**Architecture:** a new private "Vault" domain (Postgres tables + `/api/vault`
routes + UI) backed by a durable Postgres transfer queue drained by a vault
worker that runs inside the existing `catbox-fleet.yml` `session` job - no new
workflow, job, or matrix leg. The worker runs in-process in the existing hub
(`server.js`) and can be enabled on existing spoke legs with an env flag. Bytes
live in the existing private Hugging Face storage account. The existing hub mints
requests and tickets and serves the ticket routes; by default a media response is
a `307` redirect to a short-lived signed HF URL, so downloads run at HF line speed
and do not depend on the hub staying alive. Proxy delivery remains for HLS,
attachment-unsafe types, and explicitly throttled plans. Video files are handed
to the existing derivative/HLS pipeline rather than a new transcoder.

**Tech stack:** Node 24 (`node --test`), Express hub (`server.js`), PostgREST /
Supabase metadata through `src/dbAdapter.js` (`src/db.js` for SQLite, 
`src/adapters/supabase.js` for production), Hugging Face S3 storage (`src/storage/hf.js`),
existing derivative modules, plain HTML/JS `public/` UI, Postgres SQL migration.

---

## 0. What "the same as put.io" means here

The parts of put.io this plan reproduces:

| put.io capability | This plan | Phase |
| --- | --- | --- |
| Paste a magnet, `.torrent`, or URL; download runs server-side | URL fetch only | M1 |
| Private cloud library, files survive until deleted | Private vault items + files | M1 |
| Stream in the browser, including video with seeking | Ticket-authorized 307 to signed HF URL (proxy fallback) + existing HLS | M2 |
| Resume playback across devices | Existing watch-progress tables are optional; v1 stores an opaque position per file | M2 |
| Download caps, soft throttle, storage limits | Plans, reservations, usage, unthrottled by default with optional admin-set delivery cap | M3 |
| Mobile/TV apps, OAuth, API | REST + Bearer tokens first; OAuth device flow in M6 | M4 |
| Torrents and magnet links | Deferred, feature-flagged, behind legal review | M5 |
| RSS auto-download | Deferred; direct-URL feeds first | M5 |
| WebDAV / mount | Read-only WebDAV, one persistent origin | M6 |
| CLI | Thin client, no new protocol | M6 |

**Explicit non-goals for v1:** public seeding, torrent uploads, browser-extension
scraping, paid checkout (memberships are admin-granted), public sharing of vault
items, FTP, and "web downloads" that scrape arbitrary web pages. A URL transfer
downloads the bytes at the URL; it is not a yt-dlp replacement.

---

## 1. Global constraints

Read these before every phase. They are the okay-to-ship line.

1. **Durability.** The transfer row in Postgres is the queue. The hub and Supabase
   run on ephemeral GitHub Actions runners that rotate every few hours, so the
   hub must not treat its in-memory transfer, a temp file, or an open socket as
   durable. A rotation may lose at most the worker's *current* attempt, which
   the lease makes retryable.
2. **Existing Actions surfaces only.** The vault worker and delivery routes run
   inside the existing `catbox-fleet.yml` `session` job, on the hub leg that
   already serves the API. Do **not** add a workflow, a job, or a matrix leg, and
   do not add a persistent host or a separate service. The worker module
   (`src/vault/worker.js`) is started in-process by the existing hub's
   `server.js` when `VAULT_WORKER_ENABLED=1`. Another existing `session` leg may
   opt in only if it already runs that hub app; the default and verified path is
   the hub leg. This changes env values in an existing job, not its structure.
   `vault-worker.js` is a thin local/test runner of the same module, not a
   production deployment; delivery has no standalone entry point. Scaling is
   worker concurrency and parallel per-transfer ranges/PUTs on the existing
   surface.
3. **Private by default, always.** Vault content is never written with a public
   ACL, and no public URL is stored anywhere. Keys stay in the private HF account
   and are reachable only through `signedGetRequest` (proxy) or a short-lived
   pre-signed GET URL minted per ticket, whose TTL never exceeds the ticket's
   remaining lifetime. The public `/files/:name`,
   `/api/hls/:name*`, and `/api/storyboard/:name*` routes in `server.js` must
   reject `visibility <> 'public'` rows. The edge worker
   (`workers/mew-pocket-edge/index.js`) must not cache `/vault/*`.
4. **No untrusted outbound network without the SSRF guard.** Every fetch URL,
   redirect target, and RSS feed URL goes through the DNS-resolving guard. The
   existing `assertPublicUrl` in `src/api.js` is the starting point, not the whole
   answer: it validates names, not the IP actually connected to. The fetcher must
   pin the connection to a validated IP and revalidate redirects.
5. **Quota before bytes.** No transfer starts until quota is reserved. Bytes
   fetched are charged even when the transfer later fails. Nothing commits unless
   it fits the storage limit.
6. **Legal gate.** v1 is direct HTTP(S) URL fetch only. Torrents, magnets, and
   RSS are disabled by default and gated on written policy review and an abuse
   process. Do not describe the service as lawful in copy; describe what it does
   and what the operator's takedown process is.
7. **Existing conventions.** Use the DB adapter (`require('./dbAdapter')`) for new
   metadata functions and add matching implementations to both `src/db.js` and
   `src/adapters/supabase.js`. Use `register(app)` for routes (the pattern in
   `src/apiTokens.js`). Use `node --test`. Add new env vars to `.env.example`.
8. **No new heavy dependency** in M0–M2. RSS parsing in M5 may add
   `fast-xml-parser` after review; nothing else should require a runtime package.
   Torrent support, when approved, is an external daemon and is isolated in M5.
9. **Money is out of v1.** Grant memberships from the admin API. Do not reuse the
   unrelated `premium` tables (they are ad-earned watch history, not billing).
10. **Speed is a product requirement.** Ingest uses parallel ranged GETs when the
    source proves support, bounded concurrency, connection reuse, large HF
    multipart parts, and direct part uploads. Downloads default to unthrottled
    (`delivery_bps = 0`) through the signed-redirect fast path. App-side
    throttling is opt-in per plan and is the only reason to proxy a plain
    download.

---

## 2. Architecture

### 2.1 Current topology this must fit

```
browser / device ──► hub (Express, server.js)      ┐
                     Supabase metadata (PostgREST)  ├─ on ephemeral GitHub runners
                     Watchman cron (Cloudflare)     ┘   (5–6 h rotations)

existing optional worker.js (if already deployed) ──► HF storage  (not part of vault v1)
```

Three consequences drive the design:

- The hub can start a large in-process transfer, but it cannot be relied on to
  stay up for one: a rotation can cut the connection at any byte. The transfer
  therefore must not depend on that process surviving.
- It survives through Postgres: claim, lease, heartbeat, and finalize. The worker
  runs in the same rotating `session` job as the hub - no new job or matrix leg -
  so a hub rotation kills the current attempt and the next worker claims it.
  Completed transfers and stateless tickets survive.
- Production metadata is Supabase, which is reachable from both the hub and any
  `session` leg using `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`. The queue
  lives there.
- The fastest client path is not through the hub at all: after ticket
  verification, the browser is redirected to HF for the bytes. Delivery load on
  the hub is one tiny redirect per request, not one stream per viewer.

### 2.2 Target architecture

```
                browser / TV / phone
                   │                     │
                   │ ticket request      │ media (307 → short-lived signed HF URL)
                   ▼                     ▼
   existing hub leg (catbox-fleet.yml → session job, server.js, api.mew-pocket.de5.net)
      /vault UI   /api/vault/*             /vault/media/:ticket   /vault/hls/:ticket/*
      - enqueue transfer row              - verify HMAC ticket, no-store
      - mint media ticket                 - 307 to signed HF URL (default fast path)
      - CRUD items                        - proxy fallback: HLS, forced headers, throttle
      vault worker (in-process, VAULT_WORKER_ENABLED=1)
      - parallel ranged GET ──► direct multipart PUT ──► private HF account
      - lease, heartbeat, finalize, derivative enqueue, cleanup sweeps
                │                                          ▲
                ▼                                          │
   Postgres (Supabase)                             HF private bucket
      vault_items, vault_transfers, vault_usage,    keys, presigned PUT,
      vault_plans, vault_memberships, vault_events   short-lived signed GET
```

Everything above runs on the existing fleet. The vault worker starts in-process
from the existing hub's `server.js`; setting `VAULT_WORKER_ENABLED=1` on the
existing hub leg adds a worker without adding a workflow, job, or matrix entry.
Delivery routes mount in the same hub Express app, so `VAULT_ORIGIN` defaults to
`PUBLIC_BASE_URL`. There is no separate delivery deployment, no new domain, and
no new Actions surface.

Hub legs rotate, so the worker only trusts Postgres leases, and tickets are
stateless HMACs that any current hub leg can verify. A hub rotation kills the
current attempt; the next claim restarts it. A completed file never depends on
the hub: its ticket is a redirect to HF, and playback/download continues even if
the hub leg rotates mid-stream.

### 2.3 Components

| Component | Path | Responsibility |
| --- | --- | --- |
| Queue API | `src/vault/queue.js` | enqueue, claim, heartbeat, progress, finish/fail/cancel; no HTTP |
| Store | `src/vault/store.js` | items, files, usage, plans, memberships, events; owner checks |
| Tickets | `src/vault/tickets.js` | mint/verify HMAC media tickets, no DB |
| Usage | `src/vault/usage.js` | resolve plan, reserve, settle, storage check, throttle decision |
| Fetcher | `src/vault/fetch.js` | SSRF-safe range probe, parallel ranged GETs, single-stream fallback, retries, byte cap |
| Uploader | `src/vault/upload.js` | ranged chunks / stream → presigned multipart PUT with bounded memory |
| Finalize | `src/vault/finalize.js` | atomic DB commit, derivative enqueue, cleanup |
| API | `src/vault/routes.js` | `/api/vault/*`, register(app), session or Bearer auth |
| Delivery | `src/vault/delivery.js` | Express router: tickets, 307 fast path, range proxy fallback, HLS, optional throttle |
| Worker | `src/vault/worker.js` | claim loop, signals, heartbeats, sweeper; started by `server.js` |
| Local entry | `vault-worker.js` | thin local/test runner for the same worker module; not a production deployment |
| UI | `public/vault.html`, `public/js/vault.js`, `public/css/vault.css` | paste URL, progress, library, player |
| Migrations | `supabase/migrations/015-vault-core.sql`, `infra/supabase/schema.sql` | tables, indexes, RPCs |
| DB adapters | `src/db.js`, `src/adapters/supabase.js` | same function signatures on both backends |

### 2.4 Data flow: paste → play

1. User submits a URL on `/vault`. Hub authenticates the session (or API token),
   validates scheme/host with the SSRF guard, resolves plan/quota, reserves
   bytes, inserts `vault_items` + `vault_transfers` in one RPC/transaction, and
   returns `202` with the item id.
2. The in-process worker claims the transfer with a lease and re-resolves the URL
   through the SSRF guard (never trusts the earlier check). It starts with a
   ranged GET, and if the source answers `206` consistently, it pulls the file in
   part-sized ranges on parallel keep-alive connections, counting bytes against
   the reservation and pushing each range directly into a presigned multipart PUT
   on the private HF account (`createMultipart`, `presignPart`, `complete` in
   `src/storage/hf.js`). It keeps part-sized buffers in memory only, bounded by
   the configured concurrency. Sources without reliable range support fall back
   to one streamed GET feeding the same multipart uploader. No temp disk is
   required.
3. Worker calls the finalize RPC: insert the `files` row (private), mark the
   item ready, settle usage, emit an event. For video, enqueue the existing
   conversion path with the file name.
4. UI polls `GET /api/vault/items/:id` (later events/SSE) until ready. For a
   file, the UI asks `POST /api/vault/files/:id/ticket`; hub mints an HMAC ticket
   and returns a `VAULT_ORIGIN` URL (default: the existing hub origin). The
   player uses that URL for `<video>`, HLS, and download.
5. Delivery verifies the ticket and re-reads the row to confirm visibility and
   ownership. For plain downloads/playback it mints a short-lived signed HF GET
   URL with response header overrides and returns `307`; the browser then talks
   directly to HF, with range requests end-to-end. It proxies through HF only
   for HLS, when a forced header cannot be expressed on the signed URL, or when
   the plan has an explicit delivery cap. All vault responses are `no-store`.

---

## 3. Data model

All timestamps are `bigint` epoch milliseconds to match `files` and
`conversion_jobs`. Owner identity is `users.userhash` (`files.owner_hash`), so
vault rows join that column exactly as existing file rows do.

### 3.1 New tables (Postgres, `015-vault-core.sql`)

```sql
-- Plans are data, editable by an admin. Bytes everywhere.
create table if not exists vault_plans (
  code               text primary key,
  display_name       text not null,
  monthly_fetch_bytes bigint not null,
  soft_fetch_bytes   bigint not null,        -- soft notice threshold; no throttle by itself
  storage_bytes      bigint not null,
  max_file_bytes     bigint not null,
  max_active_transfers integer not null default 1,
  delivery_bps       integer not null default 0, -- 0 = unthrottled (default); >0 proxies + caps
  price_cents        integer not null default 0,       -- label only in v1
  created_at         bigint not null
);

create table if not exists vault_memberships (
  owner_hash  text primary key references users(userhash) on delete cascade,
  plan_code   text not null references vault_plans(code),
  status      text not null check (status in ('active','past_due','cancelled')),
  period_start bigint not null,
  period_end   bigint not null,
  source      text not null default 'admin',   -- admin | payment | trial
  granted_by  text,
  updated_at  bigint not null
);

create table if not exists vault_items (
  id          text primary key,
  owner_hash  text not null references users(userhash) on delete cascade,
  title       text not null,
  source_kind text not null check (source_kind in ('url','torrent','magnet','rss','upload')),
  source_url  text,
  status      text not null
    check (status in ('queued','fetching','ready','partial','failed','cancelled','takedown')),
  total_bytes bigint not null default 0,
  created_at  bigint not null,
  updated_at  bigint not null,
  deleted_at  bigint,
  takedown_at bigint,
  takedown_reason text
);
create index if not exists idx_vault_items_owner
  on vault_items (owner_hash, created_at desc) where deleted_at is null;
-- Reject a second live transfer of the same source for the same owner.
create unique index if not exists uq_vault_item_live_source
  on vault_items (owner_hash, source_kind, source_url)
  where deleted_at is null and status in ('queued','fetching');

create table if not exists vault_transfers (
  id                text primary key,
  owner_hash        text not null references users(userhash) on delete cascade,
  item_id           text not null references vault_items(id) on delete cascade,
  kind              text not null check (kind in ('url','torrent','magnet','rss')),
  source_url        text,
  requested_name    text,
  max_bytes         bigint not null,          -- reservation cap for this transfer
  reserved_bytes    bigint not null,
  state             text not null
    check (state in ('queued','fetching','uploading','finalizing','done','failed','cancelled')),
  attempts          integer not null default 0,
  next_attempt_at   bigint not null default 0,
  lease_owner       text,
  lease_until       bigint not null default 0,
  bytes_fetched     bigint not null default 0,
  error_code        text,
  error_message     text,
  cancel_requested  boolean not null default false,
  idempotency_key   text,
  created_at        bigint not null,
  started_at        bigint,
  finished_at       bigint,
  updated_at        bigint not null
);
create index if not exists idx_vault_transfers_claim
  on vault_transfers (state, next_attempt_at, lease_until);
create index if not exists idx_vault_transfers_owner
  on vault_transfers (owner_hash, created_at desc);
create unique index if not exists uq_vault_transfer_idem
  on vault_transfers (owner_hash, idempotency_key)
  where idempotency_key is not null;

-- One row per file a transfer produces. v1 always has exactly one.
create table if not exists vault_transfer_files (
  id            text primary key,
  transfer_id   text not null references vault_transfers(id) on delete cascade,
  item_id       text not null references vault_items(id) on delete cascade,
  file_name     text unique,                 -- files.name once finalized
  original_name text not null,
  mime          text,
  size          bigint not null default 0,
  object_key    text,
  state         text not null default 'pending'
    check (state in ('pending','stored','failed')),
  created_at    bigint not null
);
create index if not exists idx_vault_tf_transfer on vault_transfer_files (transfer_id);

-- Usage is counted in the membership period. period_key is the period start (ms,
-- as text) so it can key without a date type round-trip through PostgREST.
create table if not exists vault_usage (
  owner_hash     text not null references users(userhash) on delete cascade,
  period_key     text not null,
  fetched_bytes  bigint not null default 0,
  reserved_bytes bigint not null default 0,
  primary key (owner_hash, period_key)
);

create table if not exists vault_events (
  id          bigserial primary key,
  owner_hash  text not null,
  item_id     text,
  transfer_id text,
  type        text not null,                 -- created/claimed/progress/ready/failed/takedown/...
  data        jsonb not null default '{}'::jsonb,
  created_at  bigint not null
);
create index if not exists idx_vault_events_item on vault_events (item_id, id);
```

Feed tables (`vault_feeds`, `vault_feed_items`) are added in M5 only. Do not
create unused tables before then.

### 3.2 Changes to `files`

```sql
alter table files add column if not exists visibility text not null default 'public';
alter table files add column if not exists vault_item_id text;
alter table files add column if not exists deleted_at bigint;
alter table files add column if not exists original_deleted_at bigint;

create index if not exists idx_files_vault_item on files (vault_item_id);
create index if not exists idx_files_owner_visible
  on files (owner_hash, uploaded_at desc) where visibility = 'public';
```

Existing rows default to `public`, so nothing changes for the public site. A
vault file row has `visibility='private'`, `owner_hash`, `vault_item_id`,
`expires_at = null`, `storage='hf'`, `object_key`, and `account_id`. Add a check
in code, not a DB check, because `visibility` values may grow (`shared`, later).

**Backfill / compatibility:** `files` inserts in `src/db.js` and the Supabase
adapter must list the new columns only when set; defaults cover everything else.
Public file listing queries must add `visibility = 'public' and deleted_at is null`
and public media lookup must reject private rows (Task 4).

### 3.3 Plans seeded by the migration

| code | monthly fetch | storage | max file | active | soft threshold | delivery cap | price |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `free` | 2 GiB | 2 GiB | 2 GiB | 1 | 1 GiB | 0 (unthrottled) | 0 |
| `plus` | 100 GiB | 100 GiB | 20 GiB | 2 | 100 GiB | 0 (unthrottled) | 499 |
| `unlimited` | 1000 GiB | 1000 GiB | 50 GiB | 3 | 1000 GiB | 0 (unthrottled) | 0 |

All seeded plans deliver at full line speed. `soft_fetch_bytes` emits a notice and
sets a flag; it does not throttle. An admin may set `delivery_bps > 0` on a plan
to add an explicit cap, which switches media delivery to the proxy path. Prices
are display-only in v1. The numbers are env-overridable only at plan creation;
changing a plan later is an admin update, not a code deploy.

### 3.4 Atomic database operations

Add these as SQL functions in `015-vault-core.sql` (PostgREST RPC) and mirror
them with transactions in `src/db.js` for local tests:

- `claim_vault_transfer(p_worker text, p_lease_ms bigint) returns setof vault_transfers`
  — `UPDATE ... WHERE id = (SELECT id FROM vault_transfers WHERE state='queued'
  AND next_attempt_at <= now_ms AND lease_until < now_ms ORDER BY created_at
  FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`; sets `state='fetching'`,
  `lease_owner`, `lease_until`, `attempts = attempts + 1`, `started_at`.
- `reserve_vault_bytes(p_owner text, p_period text, p_amount bigint) returns boolean`
  — insert usage row if missing; increment `reserved_bytes` only if
  `fetched_bytes + reserved_bytes + p_amount <= plan monthly_fetch_bytes`.
- `finalize_vault_transfer(p_transfer text, p_file jsonb) returns files` —
  one transaction: verify the transfer is still owned and not cancelled, insert
  the private file row if missing (idempotent on `vault_transfer_files.file_name`),
  mark transfer `done`, item ready/partial, and atomically settle usage
  (`fetched_bytes += bytes_fetched`, `reserved_bytes -= reserved_bytes`, flooring
  at zero). Must be safe to call twice for the same transfer.
- `fail_vault_transfer(p_transfer text, p_code text, p_message text, p_retry boolean, p_backoff_ms bigint)`
  — release or requeue with a lease reset; settle only on final failure
  (charge `bytes_fetched`, release the unused reservation).

`src/vault/queue.js` is the only consumer of these. The worker never assembles a
finalize transaction from separate calls.

### 3.5 Env additions (`.env.example`)

```
VAULT_ENABLED=0
VAULT_WORKER_ENABLED=0                 # 1 runs the worker in-process (same origin, no new job)
VAULT_ORIGIN=                          # default: PUBLIC_BASE_URL (existing hub origin)
VAULT_URL_SECRET=                      # >= 32 random bytes, hex; media tickets
VAULT_WORKER_ID=                       # defaults to NODE_ID or hostname
VAULT_MAX_REDIRECTS=5
VAULT_FETCH_IDLE_MS=30000
VAULT_FETCH_TOTAL_MS=3600000
VAULT_WORKER_POLL_MS=1000
VAULT_LEASE_MS=120000
VAULT_HEARTBEAT_MS=30000
VAULT_TRASH_DAYS=30
VAULT_LOG_LEVEL=info
VAULT_WORKER_CONCURRENCY=2             # transfers per worker
VAULT_PART_SIZE_MB=16                  # HF part and range size (>= 5, <= 64)
VAULT_RANGE_CONCURRENCY=8              # parallel source ranged GETs per transfer
VAULT_PART_CONCURRENCY=8               # parallel HF part PUTs per transfer
VAULT_TICKET_TTL=600                   # seconds; signed URL TTL never exceeds remaining ticket TTL
VAULT_REDIRECT_DELIVERY=1              # 1 = signed 307 fast path when unthrottled; 0 = proxy fallback
```

`VAULT_ENABLED=0` keeps every vault route/worker disabled by default. The feature
is turned on per environment. `VAULT_WORKER_ENABLED=1` on the existing hub leg
(or another existing leg that already runs the hub app) adds a worker; it does
not add a job or a matrix leg. Concurrency defaults are
sized so one transfer holds at most about `2 × 8 × 16 MiB = 256 MiB` of buffers in
the steady state; lowering either concurrency reduces the peak linearly.

---

## 4. Queue and workers

### 4.1 State machine

```
            enqueue                  claim                    upload done
  queued ───────────────► queued ───────────► fetching ────┐  (all parts)   ┌──────────┐
    │                       ▲                  │            ├───────────────►│finalizing│
    │                       │ lease expired    │            │                └────┬─────┘
    │                       └──────────────────┘            │                     │ finalize RPC
    │                                                       │                     ▼
    │  cancel requested / 4xx / attempts exhausted          │                   done
    └───────────────────────────────────────────────────────┴──────────────► failed / cancelled
```

Transitions allowed by the worker code only through `src/vault/queue.js`. `queued`,
`fetching`, `uploading`, `finalizing` are claimable; the claim query also picks up
`fetching|uploading|finalizing` rows whose lease expired. `done`, `failed`,
`cancelled` are terminal.

### 4.2 Claim

`claim_vault_transfer(p_worker text, p_lease_ms bigint)` returns one row:

```sql
with candidate as (
  select id from vault_transfers
   where (state = 'queued' and next_attempt_at <= $now)
      or (state in ('fetching','uploading','finalizing') and lease_until < $now)
   order by created_at asc
   for update skip locked
   limit 1
)
update vault_transfers t
   set state = 'fetching',
       lease_owner = p_worker,
       lease_until = $now + p_lease_ms,
       attempts = t.attempts + 1,
       started_at = coalesce(t.started_at, $now),
       updated_at = $now
  from candidate c where t.id = c.id
returning t.*;
```

`$now` is computed once in a CTE (`select (extract(epoch from now())*1000)::bigint`).
The returns are plain rows; PostgREST exposes it as an RPC, called with
`supabase.rpc('claim_vault_transfer', { p_worker, p_lease_ms })`.

Before claiming, the worker first fails rows whose `attempts` already exceeded the
limit and whose lease expired (a crashed attempt must not loop forever):
`fail_vault_transfer(..., p_retry => false)`. This is the first statement of each
poll when a claim comes back with `attempts > VAULT_MAX_ATTEMPTS` (the queue
function handles it and moves to the next row).

### 4.3 Lease and heartbeat

- `VAULT_LEASE_MS=120000`, heartbeat every `VAULT_HEARTBEAT_MS=30000`.
- Heartbeat is `update vault_transfers set lease_until = now + lease, updated_at = now,
  bytes_fetched = $bytes where id = $id and lease_owner = $worker
  and state in ('fetching','uploading','finalizing')`. If it affects zero rows,
  the worker lost the lease: stop work, abort the multipart upload, and exit the
  transfer *without* finalizing.
- The heartbeat also writes progress at most once per 2 seconds, so a 4 GB
  download does not create 1,000,000 row updates. The detail UI reads
  `bytes_fetched` from the same row.
- For a >2 MiB/s fetch, the counting is per read chunk, and the UI progress is
  smoothest by writing every 2 s or every 64 MiB, whichever comes first.

### 4.4 Failure policy and retries

`classifyError(err)` returns `{ code, retryable, retryAfterMs }`:

| Condition | code | retry | note |
| --- | --- | --- | --- |
| DNS failure, connect reset, timeout, 5xx, 429 | `source_unavailable` | yes | honor `Retry-After` capped at 5 min |
| SSRF guard rejection at any redirect | `blocked_target` | no | suspicious; log the URL |
| 401/403/404 from source | `source_denied` / `source_missing` | no | exception: 403 may be hotlink protection; do not retry with different headers |
| 4xx other than 408/429 | `source_rejected` | no | |
| Body exceeds reservation / Content-Length > cap | `too_large` | no | |
| Empty body | `empty_file` | no | |
| Multipart PUT / HF 5xx or 429 | `storage_unavailable` | yes | retry attempt; abort old upload id |
| HF 4xx other than 429 | `storage_rejected` | no | log provider code |
| Lease lost | `lease_lost` | no | another worker owns it |
| Cancelled during a check | `cancelled` | no | |
| Unhandled exception | `internal` | yes | once, then fail |

Retry schedule: `delay = min(30s * 2^(attempts-1), 30min) + random(0..25%)`. Max
attempts `VAULT_MAX_ATTEMPTS=3` (limit 1–10). The reservation is held across
attempts. Every failure charges actual `bytes_fetched` against the monthly quota
(§8.3) and releases the remainder only when terminal.

**The lease is not a work lock after an abort.** If the heartbeat failed, or the
uploader threw after a finalize RPC may have landed, the worker calls
`getVaultTransfer(id)` and validates `lease_owner` and terminal state before doing
anything. Finalize is idempotent; cleanup is safe to repeat.

### 4.5 Finalize

One RPC call, one transaction:

1. Lock the transfer row by id. If `state='done'`, return the existing file row
   (idempotent retry). If `cancelled` or `cancel_requested`, mark cancelled and
   release reservation; do not insert a file.
2. Insert `files` (private, `vault_item_id`, deterministic `name`, size, mime,
   object_key, owner_hash) and `vault_transfer_files` (or upsert on file name).
3. Ensure `vault_usage.fetched_bytes += bytes_fetched` and
   `reserved_bytes = max(0, reserved_bytes - reserved_bytes)` for the period
   recorded on the transfer; record the period on the transfer at reservation
   time so a membership change mid-transfer cannot move the charge.
4. Mark transfer `done`, item `ready`, clear lease, insert `vault_events` row.
5. Return the file row.

The bytes are already durable in HF before this RPC. If the process dies after
the RPC, a retry claims the stale lease, finalize returns the existing row, and the
worker cleans up. If it dies before, the object exists under a deterministic key,
the retry re-uploads to the same key. S3 overwrite of a multipart object is fine;
old upload IDs are aborted by the sweeper.

**Deterministic keys:** `vault/<owner_hash>/<item_id>/<file_id>.<ext>` where
`file_id` is generated at enqueue. `files.object_key` is that key. A transfer
with one file has one `vault_transfer_files` row. Multi-file (torrent) reuses the
same scheme with one ids per file.

### 4.6 Sweeper

A single function, invoked by any delivery-off or worker process at startup and
every `VAULT_SWEEP_MS=300000`:

- expired leases: the claim query already handles them, but rows past max
  attempts need terminal failure. `reapVaultTransfers()` calls
  `fail_vault_transfer` for each stuck row.
- resolved stale `uploading`/`finalizing`: as above.
- expired multipart uploads whose transfer is terminal: `abort` by upload id
  from `vault_transfer_files` (or just let the provider's lifecycle rule expire
  them; add a 1-day lifecycle rule in HF).
- trash: items and files soft-deleted longer than `VAULT_TRASH_DAYS` get their
  objects removed via the storage pool, then rows removed. Never delete an object
  while another row still references the same key; keys are per file here.
- events older than 90 days; can be batched.

### 4.7 Worker contract (in-process, existing fleet)

`src/vault/worker.js` exports `startVaultWorker({ db, storage, env, log })` and
returns `{ stop, stats }`. It is the production path:

- `server.js` calls it after DB/auth setup when `VAULT_ENABLED=1` and
  `VAULT_WORKER_ENABLED=1`, and stops it on shutdown. No new job, workflow, or
  matrix leg is created; the existing hub leg is enough. Another existing
  `session` leg can set the same env flag only if it already runs this hub app
  (the default path is the hub leg, which is where delivery is served).
- refuses to activate when disabled or when credentials are missing; logs one
  line and returns a no-op handle. It requires `VAULT_URL_SECRET`, storage
  credentials, and DB access. It does not need `VAULT_ORIGIN` (the worker does
  not build media URLs); it does need the DB to enqueue derivatives.
- handles `SIGTERM`/`SIGINT` through the owning server: stop claiming, wait up to
  15 s for in-flight work, then abort. Heartbeat cancellation is not required;
  jobs are retried by lease expiry. A hub rotation is the expected kill path.
- starts the sweeper interval and logs claim/lease/fail with item id, attempt,
  bytes, and code. URLs are logged without query strings (they may contain
  tokens); the full URL is stored in the DB for the owner only, and expires from
  the log.
- `VAULT_WORKER_HEALTH_PORT` is optional and, when set, binds `/healthz` on that
  port returning `{ok:true, queue:...}` counts. In the default deployment the
  existing `/health`/control-plane surface reports the worker summary, so no new
  Actions service is needed.

`vault-worker.js` is a thin local-dev entry that calls the same module and keeps
the process alive. It is never the production deployment.

Concurrency: `VAULT_WORKER_CONCURRENCY=2` (two transfers at once per worker),
`VAULT_RANGE_CONCURRENCY=8` parallel source ranges per transfer, and
`VAULT_PART_CONCURRENCY=8` upload parts at once; the uploader part size is
`VAULT_PART_SIZE_MB=16`. More existing legs that opt in scale linearly; the
lease query distributes work. The peak buffer budget is described in §3.5.

---

## 5. Fetching and ingestion

### 5.1 URL fetch with ranged fast path

`src/vault/fetch.js` exports `openVaultSource({ url, maxBytes, partSize,
concurrency, signal, onProgress })`. After the first response it resolves to
either:

- `{ mode: 'ranged', totalSize, etag, mime, filename, first, fetchRange(start,
  end), close }`, where `first` is bytes `0..partSize-1` already in memory and
  `fetchRange` fetches a later closed byte range; or
- `{ mode: 'stream', stream, totalSize, mime, filename, close }`.

The uploader consumes `first`/`fetchRange` in ranged mode or `stream` in stream
mode. Steps:

1. Validate with `assertSafeUrl`: only `http:`/`https:`; no embedded
   username/password; port in `VAULT_ALLOWED_PORTS` (default `80,443`); hostname
   not an IP literal that is private; DNS resolution must return only public
   addresses; reject IPv6 zone ids and IPv4-mapped private addresses. Reject
   non-default ports by default because SSRF to internal services is the main
   risk. Allowlist is explicit.
2. Connect to the first validated address by pinning the DNS lookup on the
   request's agent (`lookup` callback returns the pre-validated address; TLS
   `servername` stays the hostname). Never use a proxy environment variable;
   `http.Agent`/`https.Agent` with keep-alive enabled, `maxSockets` and
   `maxFreeSockets` at least the configured range concurrency. All range
   requests for one source reuse the pinned pool; no new DNS lookup per range.
3. Send `GET` with `Accept-Encoding: identity`, a User-Agent naming MewPocket and
   an abuse contact if configured, no cookies, no Authorization, no referer. The
   first request is `Range: bytes=0-<partSize-1>`.
4. Follow at most `VAULT_MAX_REDIRECTS=5` redirects per range request. Every
   target goes through step 1 again, and the `Range` header is re-sent on the
   redirected request. Reject loops and non-`identity` content encodings.
5. Inspect the first response:
   - `206` with a valid `Content-Range: bytes 0-<n>/<total>`: enter ranged mode
     when `totalSize` is known and within `maxBytes`; `Accept-Ranges` is not
     required if the server actually honours a range. If the reported total
     disagrees with `Content-Length` or exceeds the cap, fail before uploading.
   - `200` with `Content-Length`: single-stream mode; use this response body as
     the whole file. `Content-Length` is checked against the cap first.
   - `200` without `Content-Length` (chunked): single-stream mode with the byte
     counter enforcing the cap.
   - Anything else, including `206` with a malformed or mismatched
     `Content-Range`, is classified and handled in step 8.
6. Ranged scheduling. Ranges are fixed to the uploader's part boundaries:
   `[0, partSize-1]`, then 16 MiB parts, with a possibly short last part. The
   range window and the upload window are bounded independently; at most
   `VAULT_RANGE_CONCURRENCY` reads and `VAULT_PART_CONCURRENCY` completed parts
   are outstanding. A completed range is handed to the uploader immediately;
   the fetcher pulls another range only when the uploader has room. This keeps
   download and upload overlapped without holding the file.
7. Version and integrity pinning. Create the download with the first response's
   strong `ETag` (or `Last-Modified`), sending `If-Range` on every later range.
   Each range must answer `206` with the exact requested start/end and the same
   total size. Any `200`, wrong offset/length, changed validator, or EOF before
   the last byte is an integrity failure: abort the current multipart upload,
   do not patch missing parts, and restart the attempt in single-stream mode (or
   fail if the single stream also violates the checks). Never complete a
   multipart object assembled from mismatched source versions.
8. Status handling and retries. Retry an individual range up to two times on
   transport errors, `429`, or `5xx`, with exponential backoff and jitter and
   `Retry-After` honoured. `429`/`503` halve the active range window down to 1
   until it recovers; `401`/`403`/`404`/`410` are terminal source failures. A
   failed range retry does not discard uploaded parts if the source version is
   unchanged. A multipart part-upload failure is handled by the uploader's own
   per-part retry, not by refetching the range. The attempt is still bounded by
   `VAULT_FETCH_TOTAL_MS` (1 h) and the per-read idle timeout
   (`VAULT_FETCH_IDLE_MS`, 30 s).
9. Single-stream fallback. Use the already-open `200` response rather than
   re-requesting byte zero. If ranged mode has to be abandoned after parts were
   uploaded, abort that multipart upload and start a fresh upload; do not mix
   streams from different attempts. Ranged mode is an optimization with a
   correct slow path, never a requirement for a source to work.
10. Enforce budgets: `Content-Length` is checked before reading when present;
    otherwise the byte counter stops the read. On any limit, destroy the sockets
    and throw a typed error.
11. Filename: parse `Content-Disposition` (`filename*` preferred, RFC 5987) or the
    final URL path basename. Sanitize: take basename, strip control chars, trim,
    cap at 180 UTF-16 units, strip trailing dots/spaces, fall back to
    `vault-<itemId>`. Keep the extension only if it is alphanumeric ≤ 10 chars.
    MIME: response `Content-Type` with parameters removed; if missing, derive
    from the extension; normalize; reject `text/html`, `application/xhtml+xml`,
    `image/svg+xml` as *showable* types (they are still accepted but are delivered
    only as attachments, see §6.4).

No `HEAD` probe: it doubles request latency and servers often treat `HEAD`
differently from `GET`. The first ranged GET is the probe, and its bytes are
reused.

Tests (no real network; a local HTTP test server with `VAULT_ALLOW_PRIVATE=1`
in the test env only, which also proves the guard itself by adding a second
"blocked" listener bound to 127.0.0.1 and expecting rejection when the flag is
off):

- guard and redirect cases: redirect loops, 169.254.169.254, `::1`,
  `[::ffff:127.0.0.1]`, a hostname resolving to both public and private
  addresses (must reject), oversized `Content-Length`, chunked oversize, idle
  timeout, missing filename;
- ranged fast path: a range-capable server sees multiple overlapping ranges;
  a test server that delays each response proves overlap (wall time is close to
  the slowest range, not the sum); assembled bytes match the source exactly;
- ranges without `Accept-Ranges` but with correct `206` still use the fast path;
- fallback: a server ignoring `Range` and returning `200` uses one stream and
  never calls `fetchRange`; a server whose later range returns `200`, a wrong
  offset, or a changed ETag triggers abort and a clean single-stream restart;
- retries: one failing range is retried; an exhausted range fails the attempt;
  `Retry-After` delays and 429/503 lower concurrency; 403 does not retry;
- first-response bytes are not fetched twice, and no temp files are written.

### 5.2 Parallel multipart into private storage

No full-file temp download. `src/vault/upload.js` implements
`createVaultUploader({ ownerHash, itemId, fileId, mime, ext, objectKey, storage,
partSize, concurrency })`:

- The object is written as a multipart upload of `VAULT_PART_SIZE_MB=16` parts
  (provider minimum 5 MiB applies to all but the last part). The planner checks
  `ceil(totalSize / partSize) <= 10000` before the first upload and fails the
  transfer with `too_many_parts` if exceeded; a larger `VAULT_PART_SIZE_MB` is
  fixed at deployment, not per transfer.
- Two entry points feed the same uploader. In ranged mode
  `putRange(partNumber, bytes)` receives a complete, verified range buffer; the
  part number is fixed by the source offset and must match. In stream mode
  `write(chunk)` buffers chunks into parts. `finish()` accepts an exact known
  `totalSize` and fails if the bytes received differ from it.
- Uploads overlap with fetching: up to `VAULT_PART_CONCURRENCY=8` part PUTs are
  in flight, each against its own freshly minted presigned URL from
  `presignPart`. The uploader applies backpressure to the fetcher when the
  upload window is full, so at most `rangeConcurrency + partConcurrency + 1`
  part buffers exist per transfer (about 272 MiB at defaults; a transfer
  waiting on a slow source holds fewer).
- The first successful part creates the upload via
  `createMultipart(key, { mime })`. `complete(key, uploadId, parts)` is called
  once with parts sorted by part number after every planned part is present and
  the size matches. `abort()` calls `abort`, best effort, and always runs in a
  `finally` on failure, cancellation, or integrity failure. A single transfer
  never mixes parts from two multipart upload IDs.
- Deterministic key from §4.5. Content type may be `application/octet-stream` if
  unknown; extension lives in the object key. If the source produces zero bytes,
  fail with `empty_file` and abort; never call `complete` with zero parts.
- Per-part retry: up to two retries on 5xx, 429, or transport reset, with
  exponential backoff and jitter. A freshly minted presigned URL is used on each
  retry because a stale signature is itself a likely cause of 403. The source
  buffer is held until the part succeeds or fails; with retries and multiple
  attempts, memory stays bounded by the upload window because a part slot is not
  reused while its upload is pending.
- A permanently failed part fails the transfer. The queue retries the whole
  transfer from byte zero: S3 has no supported way to resume a different
  multipart upload id, and v1 does not persist per-part offsets. That restart
  still uses the ranged fast path; it does not silently complete a partial file.
- Retry/backoff controls follow `Retry-After` on upload responses too and should
  not exceed the caller's remaining lease; a long provider outage becomes a
  normal failed attempt for lease expiry rather than an unbounded hold.

Because download and upload run concurrently and no temp file is written, a
50 GiB input is never materialized on an Actions runner's disk. Peak memory is a
function of concurrency, not file size.

Tests: byte-for-byte round trip for single-part, exact-multiple, and short-last
part sizes; part numbers sorted at completion; all planned parts required;
memory high-water mark under a fake storage that stalls parts (does not grow
with a 100 MiB source); presigned URL refreshed per retry; abort called exactly
once on failure, cancellation, and a zero-byte source; per-part 5xx/429 retry,
permanent failure, and no `complete` after abort. The fake storage records every
PUT so a test can assert the multipart upload is not completed with a gap.

### 5.3 Finished transfer side effects

After finalize succeeds:

- If the file has a derivative plan, call
  `derivative.enqueueDerive({ account, key, name, plan, size, stillExists,
  removeObject })` exactly like `queueDerivative` in `src/hfUpload.js:135`
  (plan from `derivativePlan({ mime, originalName, file.name, size, expiresAt:
  null })`). `stillExists` must return false when the private file row is gone.
  Keep the plan stored on the item (or recompute) so the UI can show "preparing
  playback" vs "not video".
- For video the raw file is already range-playable at finalize; derivatives are
  an optimization, not a requirement. Do not block `ready` on derivatives.
- Emit events `ready` and, when the derivative finishes, let the existing
  derivative code update its own metadata. Do not invent a second status system.

### 5.4 Torrents, magnets, RSS (phases, not v1)

Deferred behind `VAULT_TORRENT_ENABLED=0` and `VAULT_RSS_ENABLED=0`. Do not
implement any of this until M5 and its gate is signed off.

- **Torrents/magnets:** an external `aria2c` per transfer, run with
  `--seed-time=0 --bt-enable-lpd=false --enable-dht=false --enable-dht6=false
  --enable-peer-exchange=false --follow-torrent=mem --dir <isolated temp>
  --max-connection-per-server=4 --file-allocation=none`; one process in its own
  working dir, an unprivileged OS user or container, no access to the network
  except egress, no access to other tenants' files. Path traversal in torrent
  names is normalized before finalize. Files then go through the same
  `createVaultUploader` (upload from disk) and are quota-checked from the
  announced total, with a hard byte cap enforced on the download dir. A magnet
  requires DHT or trackers; enabling DHT is a policy decision. Do not enable
  seeding by default or allow it in this plan.
- **RSS:** `vault_feeds` (owner, URL, interval, enabled, last_polled_at) and
  `vault_feed_items` (feed_id, guid, link, seen_at) tables. The worker polls
  feeds on a schedule, parses XML with a reviewed parser (`fast-xml-parser` is
  suggested; no DOM), extracts `enclosure`/`link`, and enqueues URLs through the
  normal transfer path, respecting quota. Dedupe on `(feed_id, guid)`. Cap items
  per poll and total queued per feed. Feeds are URLs, so they need the same SSRF
  guard. If quota is exhausted, leave them unseen and try next poll.

### 5.5 Source URL privacy

The source URL can contain a token (e.g. signed CDN link) and is shown only to
the owner. `GET /api/vault/transfers` masks query strings by default and shows
the host + path. The worker logs the URL with query stripped. Events must not
store headers or full URLs; `vault_events.data` stores ids and counts only.

---

## 6. Streaming, delivery, and transcoding

### 6.1 Delivery routes in the existing hub

`src/vault/delivery.js` exports `registerVaultDelivery(app, { db, env })` and is
mounted in the existing hub Express app after body limits and before the SPA
fallback; it is not an authentication-protected route and does not read cookies
or sessions. The only public media origin is the hub origin already used by
`PUBLIC_BASE_URL`. `VAULT_ORIGIN` defaults to that value and exists only so an
existing deployment can name the same origin differently. There is no separate
delivery process, port, domain, or Actions job. The hub leg is ephemeral, but
delivery needs no local state: tickets are stateless and verified with the shared
`VAULT_URL_SECRET`, and file metadata comes from the shared database. A hub
restart replaces the receiving side of a redirect without invalidating the
already-signed downstream URL.

Tickets never carry a session. `/vault/media/<ticket>` and `/vault/hls/...` are
outside the owner API and are authorized only by the ticket plus a current file
and takedown check. Set `trust proxy` carefully when TLS terminates upstream and
require an `https:` origin for tickets in production unless
`NODE_ENV=development`. Keep the existing `/health` endpoint; no new control
surface is introduced.

Local development uses the same registration on the local hub. There is no
local-only mount flag and no separate `vault-delivery.js` entry point. Tests
start the hub app with a fake storage adapter and exercise the registered routes
directly.

### 6.2 Tickets

`src/vault/tickets.js`, HMAC-SHA256 with `VAULT_URL_SECRET` (reject shorter than
32 bytes in production):

```
payload = base64url(JSON.stringify({ v:1, fid, item, kind, exp, oid }))
sig     = base64url(HMAC-SHA256(secret, payload))
ticket  = payload + "." + sig
```

- `kind`: `stream`, `download`, `hls`. `exp`: now + 10 min (`VAULT_TICKET_TTL=600`,
  max 3600). `oid` is the owner hash (tied to the file). `fid` is
  `vault_transfer_files.id` or `files.name`; use the final `files.name` as
  `fid` for lookup, plus `item`.
- No ticket table. Verify in constant time (`crypto.timingSafeEqual`), then
  read the file row and require `visibility='private'`, `vault_item_id` not
  null, item not soft-deleted and not `takedown`. A ticket for a deleted file
  fails even if unexpired. Takedown wins immediately.
- The hub mints tickets only for the authenticated owner:
  `POST /api/vault/files/:name/ticket` with `kind` in `stream|download|hls`.
  Returns `{ url, expiresAt }` where `url` is
  `VAULT_ORIGIN + /vault/media/<ticket>` for stream/download or
  `/vault/hls/<ticket>/master.m3u8` for hls. `VAULT_ORIGIN` defaults to
  `PUBLIC_BASE_URL` (§6.1). Any signed storage URL handed back by the media route
  expires no later than `expiresAt - now`, and never longer than the ticket's
  remaining lifetime.
- Ticket lifetime bounds a leak. Treat it as a bearer token: no-store, no
  Referer leakage (set `Referrer-Policy: no-referrer` on vault pages), and do not
  put tickets in query strings (they are path segments, which are still logged;
  avoid logging the delivery access log path or redact the ticket). A rotated
  secret invalidates all tickets.
- The media ticket URL should be refreshed by the UI on 401/403 (expiry) and on
  HLS segment requests that carry the same ticket. HLS playlists are served under
  a playlist-scoped ticket; do not include long-lived presigned HF URLs.

### 6.3 Media route: signed redirect, proxy only when required

`GET/HEAD /vault/media/:ticket`:

- Verify the ticket in constant time, then read the file row. Anything not
  visible (`visibility='private'`, missing, soft-deleted, takedown) is a `404`
  and must not reveal whether the object exists. Reject methods other than
  GET/HEAD.
- A ticket is never enough to bypass a takedown or soft delete, including for a
  request in flight; the verification is repeated on each request. The owner's
  `delivery_bps` and the required disposition/type are resolved before choosing
  the path. A 30 s plan cache is acceptable for this choice, but the visibility
  check is not cached.
- `HEAD` returns the metadata needed by download managers and `<video>` probes:
  `Content-Length` (from the DB/storage metadata), `Accept-Ranges: bytes`, the
  enforced `Content-Type`, `Content-Disposition`, `Cache-Control: private,
  no-store`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy:
  no-referrer`, with no body and no provider request. If the size or type is not
  yet known, fall back to a HEAD-capable signed storage request or return `503`
  rather than a wrong length.
- **Fast path (`307`).** When `delivery_bps = 0` and this is a stream/download
  (not HLS), respond with `307 Temporary Redirect` whose `Location` is a freshly
  signed private storage GET URL. The client then fetches the bytes directly
  from the object store with its own Range requests, TCP tuning, and download
  manager; only a redirect crosses the hub for this request, so the hub adds no
  throttling and is not in the data path. Extend
  `signedGetUrl(key, { expires, responseContentDisposition,
  responseContentType })` in `src/storage/hf.js` (and pass the same values
  through `signedGetRequest` for tests) to sign `response-content-disposition`
  and `response-content-type`; never build the signed URL by hand at the route.
  Set the redirect's `Cache-Control: private, no-store`, `Referrer-Policy:
  no-referrer`, and `X-Content-Type-Options: nosniff`. A signed-URL redirect must
  not be used when either response override cannot be signed, because the safe
  `Content-Disposition` and `Content-Type` would otherwise be lost.
- The signed URL's lifetime is `min(remaining ticket lifetime, 900 s)`, never
  longer than the ticket; if the ticket has less than a few seconds left, return
  `401` so the UI refreshes it instead of issuing a URL that expires mid-download.
  The redirect is itself a bearer credential: do not include it in access logs,
  analytics, or recordings. The 307 preserves `Range` for GET; no method rewrite
  is needed. The provider must honour the signed response overrides — verify this
  against the real storage bucket in M2 before enabling the fast path, and have
  the route always capable of using the proxy path.
- **Proxy fallback.** Use the proxy when `delivery_bps > 0` (a redirect cannot
  enforce a throttle), for HLS (playlists and segment URLs must be rewritten),
  when a required response override is unavailable, or when the provider or
  `VAULT_REDIRECT_DELIVERY=0` disables redirect delivery. Read the object with
  `signedGetRequest(key, { range, method, responseContentDisposition,
  responseContentType })` from `src/storage/index.js` / `src/storage/hf.js`.
  Never use `publicUrl` or `resolve()` with a public branch, and never follow a
  user-supplied URL. Forward one `Range: bytes=a-b` only (malformed or multiple
  ranges → `416`); pass through the provider's `206`, `Content-Range`,
  `Content-Length`, `ETag`, `Last-Modified`, and `Accept-Ranges`. If a provider
  returns `200` to a range request, do not read/slice the whole object into
  memory: return the provider status unchanged, or use a streaming transform
  that drops leading bytes while counting. Prefer configuring the request so the
  provider honours the range.
- Set on every proxied response (and on the 307 as above):
  `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`,
  `Content-Disposition` per §6.4, and `Referrer-Policy: no-referrer`. A proxy
  stream is cancelled when the client disconnects; the upstream request is
  aborted.
- No range → full stream in proxy mode; a browser download can use the same route
  without a range. The fast path supports range and full GET equally.
- Never cache `/vault/*` or `/vault/media/*` in the edge worker. Tickets are per
  request and must not become a shared cache key.

### 6.4 Inline vs attachment

Only a small allowlist is rendered inline on the delivery origin: `video/*`
(MP4/WebM), `audio/*`, raster images (`image/png`, `jpeg`, `gif`, `webp`, `avif`),
and `application/pdf`. Everything else, including HTML, XHTML, SVG, XML, JS,
and unknown types, is `Content-Disposition: attachment`. Even for inline media,
`nosniff` is set on proxied responses. This origin never serves user HTML, so an
uploaded HTML file cannot run scripts in the vault origin's context. Since the
origin has only stateless ticket routes and no cookies, XSS impact would still be
low, but do not rely on that.

Use one `deliveryHeaders(file, kind)` helper for both paths. It returns a safe
`Content-Disposition` with an ASCII fallback plus an RFC 5987 `filename*`,
control characters and path separators stripped, and a forced `Content-Type`
from the same allowlist decision. For the signed redirect, pass exactly those
disposition and type values as `response-content-disposition` and
`response-content-type`; those overrides are part of the signature and cannot be
changed by the client. If the storage provider does not reflect them, this file
must take the proxy path instead. The storage bucket is not the vault origin and
holds no vault cookies, so a directly fetched inline file is isolated; still do
not widen the allowlist. An attachment's filename must never be taken from a
redirect or from the user's query string, only from the stored file row.

### 6.5 Optional throttling

Speed is the default: every seeded plan has `delivery_bps = 0`, which means
unthrottled and which keeps the signed-redirect fast path (§6.3) available.
`soft_fetch_bytes` only records a soft-usage notice and a metric; it does not
switch on a throttle by itself. There is no per-transfer throttle flag in v1.

Only an explicit plan with `delivery_bps > 0` is capped. Because a redirect
cannot enforce a rate, that case always uses the proxy path regardless of the
header policy. Resolve the owner's plan from a 30 s cache (per hub process),
then implement the cap with a token bucket in the relay loop: read upstream
chunks, write to the client, decrement allowance by bytes, and `await` the
computed time before the next read. Backpressure is naturally enforced
(`write()` false → wait for `drain`). Never buffer the whole object. A throttled
stream must still be cancellable: abort upstream when the client closes. The
30 s plan cache is an acceptable overrun for a plan change; the value is never
cached in a signed URL or query string.

Tests: `delivery_bps=0` takes the 307 path for stream/download and never opens a
provider read; HLS always proxies; `delivery_bps > 0` always proxies and measurably
paces bytes (two windows at the configured rate, with a fake clock or a loose
lower bound); changing the plan is observed within the cache interval; a
disconnect aborts the upstream read; and the option is never inherited from a
client header or query.

Per-account throttling across concurrent connections: v1 applies the cap per
ticket; a plan with 2 devices could get 2x. If strict per-account is required,
add a per-owner token bucket in memory (single delivery process) or Redis; note
as a known limitation until M3's load test decides.

### 6.6 HLS and derivatives

Use of the existing HLS layer is part of the payoff, but it is not needed for the
first streaming release.

- M2 ships progressive range streaming with the raw file. A 4 GB MP4 works because
  the browser ranges; no transcode is required to watch.
- M2b: after derivatives exist (the existing `derivative.js` pipeline, reused),
  playback chooses the best rendition. `src/hls.js` can package HLS from existing
  renditions. The delivery layer must rewrite playlist URLs so segments are
  requested under the playlist ticket (`/vault/hls/<ticket>/...`). A single
  ticket with a `prefix` (the file's own derivative prefix) and an `exp` is
  passed through all requests. If HLS generation emits presigned HF URLs, the
  implementation must stop doing that for vault files and emit ticket-relative
  paths instead. Inspect `src/hls.js` at implementation time; do not assume its
  output shape.
- Playback position: use a new, small `vault_playback(fid, owner_hash,
  position_ms, updated_at)` table or localStorage. put.io-style resume across
  devices needs the table; local storage is acceptable for M2. If using the
  existing watch-history tables would leak vault titles into public features,
  do not reuse them.

---

## 7. API, clients, and device apps

### 7.1 REST surface (all under `/api/vault`, session or Bearer token)

Auth: reuse the session resolver (`req.user` set by `sessionMiddleware`) and
`apiTokens.resolveRequestToken(req)` for Bearer/X-API-Key, exactly the dual path
the file API uses. A small `requireVaultUser(req)` helper returns the owner
`userhash` or `401`. All queries filter by `owner_hash`; ids are unguessable and
every lookup includes the owner predicate, so an id from another tenant is a
`404`, not a `403`.

| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| POST | `/api/vault/transfers` | `{ url, name?, idempotencyKey? }` | `202 {transfer, item}` or `409 duplicate` |
| GET | `/api/vault/transfers` | `?state=&limit=&before=` | `{transfers:[...]}` |
| GET | `/api/vault/transfers/:id` | | `{transfer, item, files}` |
| DELETE | `/api/vault/transfers/:id` | | `202 {state:'cancelling'}`; terminal already → 409 |
| GET | `/api/vault/items` | `?q=&limit=&before=` | `{items:[...]}` |
| GET | `/api/vault/items/:id` | | `{item, files, playback?}` |
| PATCH | `/api/vault/items/:id` | `{title}` | `{item}` |
| DELETE | `/api/vault/items/:id` | | `202` (soft delete, 30 d trash) |
| POST | `/api/vault/items/:id/restore` | | `{item}`; only within trash window |
| GET | `/api/vault/files/:name/ticket` | POST `{kind}` | `{url, expiresAt}` |
| GET | `/api/vault/usage` | | `{plan, period, fetchedBytes, reservedBytes, storageBytes, limits, throttled}` |
| GET | `/api/vault/plans` | | public list of plan names/limits (no admin fields) |

`POST /transfers` validation sequence: URL shape + guard (no DNS pin yet, that's
the worker's job) → membership/plan → active transfer count → storage check
(current bytes + reservation) → monthly fetch quota reserve → insert item +
transfer atomically. Return `402`/`403` for plan limits? Use `403` with a code
and a human message plus a "Upgrade" link; no payment flow in v1.

Error format: `{ error: { code, message, retryable? } }`, the same envelope the
current API uses. Stable codes: `invalid_url`, `blocked_target`,
`quota_exceeded`, `storage_exceeded`, `too_many_transfers`, `plan_required`,
`not_found`, `cancelled`, `source_unavailable`, `too_large`, `empty_file`,
`storage_unavailable`. Do not include upstream response bodies in errors.

Upload from a browser is not part of the put.io-style flow, but a "keep this
file" action can reuse `uploadSessions`. That is a later enhancement; do not
build it in M1.

### 7.2 Idempotency

`idempotencyKey` is unique per owner. A second POST returns the existing item and
transfer with `200` instead of creating a duplicate. The unique index on
`(owner_hash, idempotency_key)` enforces it under concurrency. Without a key, a
duplicate URL while a transfer is live hits the unique live-source index and
returns the existing live transfer with `409` or `200` (pick `200` + a flag so
double-clicks are harmless). Document that a new URL of the same source after
failure is allowed; only queued/fetching are blocked.

### 7.3 UI (M1)

`public/vault.html` + `public/js/vault.js`, linked from the signed-in header
only. It shows:

- a paste box accepting one URL. On submit, POST and optimistically show a row.
- a transfer row: progress bar from `bytes_fetched / max_bytes` until ready,
  state label, cancel, and error text mapped from codes (never raw errors).
- the library: file name, size, date, actions (Play, Download, Copy link? No —
  vault links are private tickets; "Copy link" mints a short-lived link only if
  that is explicitly desired. Default omit.) Delete with confirmation.
- a player: `<video controls>` with the ticket URL; when the ticket expires, the
  player must fetch a fresh one and restore the timestamp. Handle 401 by
  re-ticketing once.
- usage: monthly bytes left, storage used. Show the plan and a note that caps
  are enforced server-side.
- poll `GET /api/vault/items/:id` every 2 s while any item is active; back off
  to 10 s and stop on terminal states. Do not poll when the tab is hidden.
- no emojis, accessible labels, keyboard reachable; the existing site design
  tokens apply. The page must work without JS for listing only if that is cheap;
  otherwise the sign-in gate is server-side and the app is JS-driven.

### 7.4 Apps

- **v1:** the web UI. No native app.
- **M4:** API tokens are already enough for a CLI and a "download to device"
  flow. Publish a short "Vault API" doc with curl examples. Add
  `GET /api/vault/items?since=` for sync; keep polling, no webhooks.
- **M5+:** if actual TV/mobile demand exists, add OAuth 2.0 device
  authorization (`/oauth/device`, token endpoint) instead of asking users to
  paste API tokens. Do not invent custom auth. Casting uses the existing HLS or
  progressive stream URLs; cast devices need an unauthenticated short-lived
  ticket URL and may not support headers, which the ticket path already handles.
- **WebDAV (M6):** read-only, basic auth with an app-specific password (an API
  token derived per app), PROPFIND/GET/HEAD, ranged GET. Mount it on the same
  hub origin from `registerVaultDelivery`, not a separate persistent service;
  each request resolves the user and file. Hub rotation can cut a long mount,
  and the client reconnects; no WebDAV state survives in the process. Mounting a
  100 GB library must not produce presigned URLs that bypass quota and takedown;
  the WebDAV handler must go through the same usage check and optional throttle.

---

## 8. Billing, quotas, and limits

### 8.1 Plan resolution

`resolvePlan(ownerHash, now)` returns the active membership row and its plan, or
the `free` plan when there is no active membership or `period_end <= now`. A
lapsed membership never deletes files. When a membership period ends, the next
transfer starts a new `vault_usage` row keyed by the new period start; old usage
remains history. In v1 admins set `vault_memberships` via an admin endpoint or
SQL; there is no checkout. Do not read the `premium` tables.

Where the period is recorded: on each transfer at reservation time
(`period_key`), so the final settle step updates the same row even if the
membership changes mid-transfer.

### 8.2 Reservation

At enqueue (and for every future source in a feed/torrent), inside one
transaction/RPC:

1. `amount = min(plan.max_file_bytes, remaining_monthly_fetch)` (if remaining is
   zero, fail with `quota_exceeded`).
2. Check current storage: `sum(files.size) where owner and vault + reserved
   growth` — because the reservation is a cap on fetched bytes and the stored
   size may be smaller, storage is enforced at finalize against actual bytes;
   reject at enqueue if the user's current storage is already at the cap, and
   reject at finalize if `used + size > storage_bytes`. A 20 GB limit with 5 GB
   used allows a 20 GB file to start but may fail at finalize if it actually
   stores 18 GB. To avoid charging quota for a file that cannot be stored:
   reserve `min(amount, storage_bytes - used)` as the transfer's `max_bytes`, so
   an oversized download stops early with `too_large` rather than filling disk.
   Fetched bytes that were discarded still count (they are within the smaller
   reservation).
3. `reserve_vault_bytes` increments `reserved_bytes` only if
   `fetched_bytes + reserved_bytes + amount <= monthly_fetch_bytes`; return
   boolean. Under concurrency this is a row lock, so two simultaneous requests
   cannot both take the last byte.
4. Insert the transfer with `max_bytes = amount`, `reserved_bytes = amount`,
   `period_key`. The item is created first. If any step fails, roll back all of
   it.

Cancellation and failure: terminal failure charges actual bytes and releases
the rest. A transfer that fetched 1.2 GB of a 3 GB cap and then failed charges
1.2 GB. A user who deletes a file does not get fetch quota back; storage quota
is freed only when the trash is purged (or immediately? choose: count storage
for soft-deleted items until trash purge; show both in the UI; this plan counts
it until purge and says so on the delete dialog).

### 8.3 Delivery throttle

Unthrottled is the default and is part of the product promise: every seeded plan
has `delivery_bps = 0` and downloads use the signed-redirect fast path. Soft
usage (`fetched_bytes >= soft_fetch_bytes`) raises a warning/notice and an admin
metric, not a slowdown. A plan may set `delivery_bps > 0`; that is the only way
to turn on a cap, and it forces the proxy path so the rate can actually be
enforced. The hard monthly cap still blocks new transfers regardless of the rate
setting.

Plan changes take effect on the next ticket. A direct redirect is already signed
and cannot be re-rated, so it runs at full speed for at most its short TTL (900 s
or the ticket's remaining life, whichever is shorter). A proxied stream sees the
change within the 30 s plan cache. Document this rather than claiming mid-stream
precision.

### 8.4 Storage accounting and deletion

- Storage bytes = `sum(size)` over non-purged private files owned by the user
  (including trashed, until purge). Use a SQL view/RPC `vault_storage_bytes`.
- Delete item → `deleted_at` set, status unaffected, ticket lookups now fail
  immediately (takedown-like), UI can restore within 30 days. Purge job removes
  HF objects, then the `files` and vault rows. If an object remove fails because
  it is already gone, treat as success; on other errors, keep the row and retry
  next sweep.
- A deleted file's public queries must not find it: enforce
  `visibility='public' and deleted_at is null` (see Task 4).
- Quota display must use the same SQL as enforcement so "used" never disagrees
  with "rejected".

### 8.5 Admin

`POST /api/vault/admin/membership` (role = `admin`, checked against `users.role`
or the existing admin middleware used by `src/adminApi.js`): set plan, period
start/end, status. Return 404 for unknown plans. Every change writes a
`vault_events` row with type `admin.membership` and the actor. Do not add
payment-provider code in v1. A read-only `GET /api/vault/admin/usage?owner=` can
wait; include it only if the admin UI is in scope.

---

## 9. Legal and abuse

This is not legal advice. The operator must review this section with a lawyer in
the operating jurisdiction before enabling URL fetch publicly.

- **What the service does.** The user provides a URL; the server retrieves the
  resource and stores a private copy for that user. It does not index the web,
  search for content, or seed torrents. Terms must say the user is responsible
  for having the right to the material and that the operator can remove content.
- **Abuse contact and takedown.** Add an `abuse@` mailbox and a documented
  process. A rights-holder notice must be actionable from the item id or file URL
  (when shared — not in v1, where nothing is public; the operator may still get
  a notice from a source site). A takedown sets `vault_items.status='takedown'`,
  sets `takedown_at/reason`, and delivery rejects all tickets immediately
  (checked in both the ticket mint and delivery verify). Keep an audit trail in
  `vault_events`; preserve metadata while legal retention requires it, and make
  purge a two-step operator action.
- **Repeat infringers and account suspension.** A simple policy: after N valid
  takedowns (say three), an admin can suspend the account; the flag and its
  reason are recorded. Do not build a full court process.
- **Logging.** Keep `vault_events` (who, when, item, source hash, bytes) for 90
  days; do not log URL query strings in normal logs. Source URLs may be required
  for takedown matching; keep them on the item and restrict to admin/owner. Do
  not keep fetched content longer than needed after account deletion beyond the
  trash window, subject to legal-hold overrides.
- **No seeding.** Not in v1 and not promised. If torrent support is later
  approved, it must be upload/download without seeding, with DHT/PEX/LPD off and
  egress controls. A public seeding network changes the legal analysis and the
  infrastructure requirements (open ports, ISP relations) and is out of scope.
- **Prohibited use.** Terms should forbid CSAM, malware, and content that
  violates the law, with immediate account termination. Add a report path for
  users. This plan does not add automated content scanning; if that is required
  in your jurisdiction, add it before launch and record the false-positive
  appeal path.
- **Third-party terms.** Fetching a site does not grant a licence to that site's
  content. Some sites require login or forbid downloading; the fetcher does not
  authenticate to sources or bypass paywalls, DRM, or access controls. That is
  both a product line and a legal one: no cookies, no login, and no
  anti-bot circumvention. If a source returns a login wall, fail with
  `source_denied`.
- **Privacy.** Vault contents are private; the operator can technically access
  the storage account and database. Say so in the privacy policy and only grant
  staff access through an audit trail. Do not claim end-to-end encryption.
- **Data location.** Private files live in the operator's HF account; the
  privacy policy must name the provider and the region if material.

---

## 10. File structure

New files are listed with the single responsibility each owns. Existing files
that change are marked `~`. Do not rename existing modules.

```
vault-worker.js                         ~ thin local-dev entry for the worker; production starts it in server.js
src/vault/
  store.js                               data access: items, transfers, files, usage
  queue.js                               claim/heartbeat/finalize/fail wrappers; sole state machine
  plans.js                               plan constants, resolvePlan, period keys
  usage.js                               reserve/charge/release + storage bytes SQL
  ssrf.js                                URL parse + DNS resolve + pin + redirect guard
  fetch.js                               openVaultSource(): guarded ranged GET / stream fallback
  upload.js                              createVaultUploader(): 16 MiB parts, concurrent presigned PUTs
  worker.js                              startVaultWorker(): in-process claim/fetch/upload loop
  finalize.js                            finalize transfer, create private file + derivative plan
  tickets.js                             HMAC mint/verify
  routes.js                              /api/vault/* Express router (register(app))
  delivery.js                            registerVaultDelivery(): ticket media routes, 307 or proxy, HLS
  errors.js                              typed error + classifyError()
server.js                               ~ mount ticket delivery, mount API routes, guard private rows, start worker
src/storage/hf.js                       ~ signed URL response overrides (disposition, type)
src/hfUpload.js                         ~ reuse queueDerivative path or export it for vault finalize
src/jobs.js                             ~ (only if sweeper is hosted there; otherwise worker only)
test/
  vaultSsrf.test.js
  vaultFetch.test.js
  vaultUpload.test.js
  vaultStore.test.js
  vaultQueue.test.js
  vaultWorker.test.js
  vaultRoutes.test.js
  vaultTickets.test.js
  vaultDelivery.test.js
  vaultVisibility.test.js
  vaultPlans.test.js
  vaultUsage.test.js
  vaultThrottle.test.js
public/vault.html
public/js/vault.js
public/css/vault.css (or reuse the existing stylesheet)
supabase/migrations/015-vault-core.sql
infra/supabase/schema.sql                ~ same DDL for fresh installs
src/db.js                                ~ SQLite DDL + store functions for tests/dev
src/adapters/supabase.js                 ~ RPC wrappers for the SQLite-parity store
```

Do not add a new framework. Use the existing `pg`/Supabase client through
`src/dbAdapter.js`, the existing Express version, and plain `fetch` for source
downloads only if streaming is impossible with `http(s).request` — it is not; use
`http`/`https` with a pinned lookup. No new runtime dependencies for M0–M2
besides nothing.

---

## 11. Tasks

Each task is one commit. Every task starts from a failing test, then the
smallest implementation, then a green run. Run the focused test file while
working; run `npm test` before every commit. Commit messages are provided.

Useful commands:

```
node --test test/vaultStore.test.js
node --test test/vaultSsrf.test.js
npm test
git add <files> && git commit -m "<message>"
```

### M0 — Schema, plans, and flags

**Task 0.1 — Add the vault schema (Postgres + SQLite) with no behavior.**
Files: `supabase/migrations/015-vault-core.sql`, `infra/supabase/schema.sql`,
`src/db.js`.

Test (`test/vaultStore.test.js`, first case): with a temp SQLite DB, run the
bootstrap and assert that `vault_items`, `vault_transfers`, `vault_files`,
`vault_usage`, `vault_events`, `vault_plans`, `vault_memberships` exist and that
`files` has `visibility`, `vault_item_id`, and `deleted_at`.

Steps:
1. Write the failing test against a fresh `DATA_DIR` and `db.init()` (or the
   existing test DB helper; follow `test/conversionQueue.test.js`).
2. Add the DDL from §3 to `src/db.js` and to `schema.sql`; copy the same statements
   into the migration with `if not exists` and a transaction. Seed the three plan
   rows with `on conflict do nothing`.
3. Run focused test, then `npm test`.
4. Commit: `db: add vault schema and plan seed`.

Do not create RPCs in this task; only tables, indexes, and columns.

**Task 0.2 — Standard plan catalog and resolver.**
Files: `src/vault/plans.js` + test.

Test: `resolvePlan` returns `free` for null membership, `plus` for an active
membership, and `free` once `period_end` is in the past; `periodKey` is the UTC
month for free and the membership start (UTC) otherwise; unknown plan names throw
`unknown_plan`.

Steps:
1. Test first.
2. Implement pure functions: `getPlan(name)`, `resolvePlan(membership, planRows,
   now)`, `periodKey(membership, now)`, `monthStart(now)`.
3. Keep the numeric plan table in one object **and** read it from `vault_plans`
   in production; tests use the object. Never hardcode plan numbers in routes.
4. Commit: `vault: add plan catalog and period resolver`.

**Task 0.3 — Store interface: items with owner scoping.**
Files: `src/vault/store.js`, `src/db.js`, `src/adapters/supabase.js`, tests.

Test: create two users; `createItem({owner, url})`; `getItem(id, ownerA)` returns
the row; `getItem(id, ownerB)` returns null; `listItems(ownerA)` only lists
ownerA's rows; soft-delete makes `getItem` return null for normal lookups and
`getItemForTrash` return it.

Steps:
1. Test first.
2. Add SQLite functions in `src/db.js`; add matching Supabase functions in
   `src/adapters/supabase.js` following the existing `createFile`/`getFile` shape
   and naming (`vaultGetItem`, etc.). Add `vault_items` table to `src/db.js`.
   Every query takes `ownerHash` and includes `owner_hash = $owner`.
3. Commit: `vault: add owner-scoped item store`.

**Task 0.4 — Feature flag and empty route skeleton.**
Files: `src/vault/routes.js`, `server.js`, test.

Test: with `VAULT_ENABLED` unset, `POST /api/vault/transfers` returns 404; with
`VAULT_ENABLED=1`, an unauthenticated request returns 401; with a session, a
malformed body returns `{error:{code:'invalid_url'}}` with 400. Do not require a
real DB for the 401 case.

Steps:
1. Test first using the app factory in `test/api.test.js` (reuse its server-start
   helper).
2. Create `routes.js` exporting `register(app)`. In `server.js`, call
   `require('./src/vault/routes').register(app)` only when
   `process.env.VAULT_ENABLED === '1'`. Resolve the user by checking
   `req.user` then `apiTokens.resolveRequestToken(req)`.
3. Commit: `vault: add flag-gated API skeleton`.

**Task 0.5 — Migration and deployment notes.**
Files: `docs/superpowers/plans/2026-12-28-mewpocket-vault.md` (only if not
already covered), `docs/vault-deploy.md` optional.

Steps:
1. Verify the migration applies to a scratch DB: `cd supabase; ./remote.sh push
   migrations/015-vault-core.sql` (see `supabase/remote.sh` usage first; do not
   run against production without explicit go-ahead).
2. Confirm `schema.sql` and migration match using a diff of the DDL section.
3. Commit only if you added the doc: `docs: vault migration and deploy notes`.

### M1 — Fetch, store, and list

**Task 1.1 — SSRF guard as a pure module.**
Files: `src/vault/ssrf.js`, `test/vaultSsrf.test.js`.

Test cases:
- allows `https://example.com/file` with all resolved addresses public;
- rejects `file:`, `ftp:`, `data:`, `javascript:`;
- rejects embedded credentials `https://user:pass@example.com/`;
- rejects private/loopback/link-local/CGNAT/multicast and IPv6 `::1`,
  `fc00::/7`, `fe80::/10`, `::ffff:127.0.0.1`;
- rejects a mixed answer when one address is private;
- rejects ports not in `VAULT_ALLOWED_PORTS` (default 80,443);
- with `VAULT_ALLOW_PRIVATE=1` (only for tests) allows 127.0.0.1.

Steps:
1. Write the tests, no network: inject a `resolve` function or use `dns.lookup`
   with an injected stub.
2. Implement `isPrivateAddress(ip)`, `normalizeUrl(raw)`, and
   `async resolveSafeTarget(url, { resolve, allowPrivate, allowedPorts })`
   returning `{url, host, port, address, family}`.
3. Commit: `vault: add SSRF guard for source fetches`.

**Task 1.2 — Guarded ranged source fetch with stream fallback.**
Files: `src/vault/fetch.js`, `test/vaultFetch.test.js`,
`scripts/vault-fetch-bench.js`.

Test (all against local `http` servers; `VAULT_ALLOW_PRIVATE=1` only in the test
env, with a second test proving the guard rejects a private target when the flag
is off): a range-capable/range-required server, a server that ignores `Range`
and returns `200`, a redirect chain of 6, a redirect to
`http://169.254.169.254/`, a hostname resolving to both public and private
addresses, a response with `Content-Length: 999999999`, a chunked oversize body,
a stalled socket (short injected timeouts), a 429 with `Retry-After`, a 503 that
recovers, a 403, and filenames in `Content-Disposition*` and the final URL.
Use test timeouts in milliseconds, not production minutes.

Assertions, matching the contract in §5.1 and §5:

- `openVaultSource` resolves the first range (starting at 0) and never issues a
  `HEAD`; a `206` enters ranged mode with the returned metadata; a `200` enters
  streaming mode and ignores ranged requests thereafter;
- consumed bytes match the source exactly, including a short final part; a body
  larger than `maxBytes` throws `too_large`;
- a redirect cap throws `blocked_target`; private metadata targets are never
  requested; redirects preserve the Range header;
- a changed ETag/Last-Modified or a wrong range offset aborts the current
  attempt and restarts as a single stream exactly once, with no gap or duplicate
  assembly; a range server without `Accept-Ranges` but with a valid `206` uses
  the fast path;
- a 302-delayed test server demonstrates true overlap: two concurrent
  `fetchRange` calls finish in about the slower one's time, not the sum; the
  same test also checks the first bytes are not fetched twice and no `<part>.tmp`
  or other temp file exists;
- each range retries at most twice on transport/429/5xx with `Retry-After`
  honored and jitter; 429/503 halves the active range window to 1; 401/403/404/410
  do not retry; an exhausted retry fails the attempt;
- the filename is sanitized (`report-final.pdf`), the metadata `Content-Type` is
  used, and both idle/total budgets cancel an active request without leaking
  sockets.

Steps:
1. Test first; inject timeouts (`idleMs`, `totalMs`), a clock, and a resolver so
   the suite runs in seconds.
2. Implement `openVaultSource({url, maxBytes, partSize, concurrency, signal,
   idleMs, totalMs, resolve})` per §5.1 using `http`/`https`, a pinned lookup, a
   manual redirect loop that revalidates every hop, identity encoding, and Node's
   keep-alive agent with a bounded socket count; no third-party HTTP client.
   First request is `Range: bytes=0-<partSize-1>`; `If-Range` uses the strong
   ETag (or Last-Modified when no ETag). Return either the ranged handle with
   `fetchRange(start,end)` or the fallback stream.
3. Validate every returned range's status, offset, length, and identity before
   resolving it; a mismatch throws the classified integrity error so the caller
   can abort and restart. Use `classifyError` from `src/vault/errors.js`.
4. Add `scripts/vault-fetch-bench.js`: one local range-capable server, one
   single-stream read and one `openVaultSource` read of the same size (default
   64 MiB, configurable), median of 3, prints `singleMiBps`, `rangedMiBps`, and
   their ratio. It is a manual benchmark, not part of `node --test`, and it must
   not touch the network. Record the command and numbers in the PR.
5. Commit: `vault: fetch sources with parallel ranges and guarded fallback`.

**Task 1.3 — Parallel multipart uploader with bounded memory.**
Files: `src/vault/upload.js`, `test/vaultUpload.test.js`.

Test: a fake storage object records `createMultipart`, `presignPart`, `complete`,
`abort` and accepts PUTs from a local HTTP server. Feed a 40 MiB source in odd
chunks with 16 MiB parts and a concurrency of 8; assert parts are 16/16/8 MiB,
all parts except the last are ≥5 MiB, part numbers ascend at completion, and
at most 8 PUTs are ever in flight. Also test an exact multiple (32 MiB → two
16 MiB parts), a source that stalls the sink while memory is sampled, a
short/failed final part, and that abort is called exactly once when writing
throws or the transfer is cancelled.

Steps:
1. Test first with an in-memory sink and fake presigner that returns the local
   test server URL. Feed the uploader either `putRange(n, bytes)` (ranged mode)
   or `write(chunk)` (stream mode), matching §5.2. Keep the peak-buffer
   assertion independent of file size.
2. Implement `createVaultUploader` with 16 MiB part buffering
   (`VAULT_PART_SIZE_MB`), a bounded part queue (`VAULT_PART_CONCURRENCY=8`),
   one presigned PUT per part attempt, at most two retries per part, and a
   `finally` abort on an incomplete upload. Use the existing storage pool methods
   (`createMultipart`, `presignPart`, `complete`, `abort`) through an injected
   `storage` object so the unit test needs no HF credentials.
3. Apply backpressure through the part queue so the fetcher cannot outrun the
   upload window (§5.2); verify the measured peak in the test.
4. Commit: `vault: stream parsed ranges into parallel multipart uploads`.

**Task 1.4 — Transfer queue store (claim, heartbeat, finalize).**
Files: `src/vault/queue.js`, `src/vault/store.js`, `src/db.js`,
`src/adapters/supabase.js`, `test/vaultQueue.test.js`.

Tests (SQLite first, then a mocked Supabase client for RPC argument names):
- enqueue creates `queued` rows with reservation;
- two claims return two different rows; a third returns null;
- after `leaseMs` passes, the row is claimable again and `attempts` increments;
- a heartbeat from the owner extends the lease; from a non-owner it does
  nothing;
- `finalize` creates the file row once and is idempotent on repeat;
- `fail` releases the reservation, charges `bytes_fetched`, and respects
  `retry:false`.

Steps:
1. Test first against SQLite with a fake clock (pass `now` into queue functions
   where practical; the SQL uses epoch ms).
2. Implement `enqueueTransfer`, `claimTransfer`, `heartbeatTransfer`,
   `finalizeTransfer`, `failTransfer`, `cancelTransfer`, `getTransfer` in
   `vault/queue.js`, delegating to store functions. SQLite has no
   `FOR UPDATE SKIP LOCKED`; use a `BEGIN IMMEDIATE` and a select-then-update in
   one transaction to preserve the same contract in tests.
3. In `src/adapters/supabase.js`, wrap the same names with `rpc()` calls. Add the
   SQL functions to the migration and `schema.sql` now (this is the first RPC
   commit; keep the SQL readable and add a comment for each).
4. Commit: `vault: add durable transfer queue with leases`.

**Task 1.5 — In-process worker end-to-end with fakes.**
Files: `src/vault/worker.js`, `server.js`, `vault-worker.js`,
`test/vaultWorker.test.js`.

Test: start the hub app (or its worker bootstrap) with `VAULT_ENABLED=1`,
`VAULT_WORKER_ENABLED=1`, `VAULT_WORKER_CONCURRENCY=2`, injected HTTP fetch
(source is the local test server), fake storage, and SQLite. Enqueue a URL; wait
until the transfer is `done`. Assert one private file row exists, `object_key`
starts with `vault/<owner>/`, the reservation is settled, and a failed fetch is
retried and then marked failed with the charge. While fetching, assert the upload
began before the whole source was read (the fake source pauses and the fake
storage reports a part as soon as it arrives); assert at most one worker loop per
configured slot claims a transfer, and that two slots make progress
concurrently. Also assert a range-capable source uses the ranged path and the
fallback source completes. Run the poll at 20 ms so the test is fast.

Steps:
1. Test first, using `runVaultWorkerOnce({...deps})`/`startVaultWorker` exported
   from `src/vault/worker.js`; keep `vault-worker.js` a thin main that only calls
   the same module for local development. No new Actions job.
2. Wire the worker into the existing hub start path after DB and auth are ready
   but before listening (`VAULT_ENABLED=1` and `VAULT_WORKER_ENABLED=1` only), so
   the existing hub leg runs it in-process. The existing `worker.js` service and
   `catbox-fleet.yml` remain untouched. Wire `stop()` to SIGTERM with a bounded
   drain (about 15 s); a lease that cannot finish is left to expire and be
   reclaimed, never finalized partially.
3. Pipeline fetch → uploader inside one claim, with heartbeats while ranges are
   in flight and cancellation re-checked between claims and during a transfer.
   On failure use `classifyError`, abort the multipart upload, and settle the
   reservation through the queue exactly once. The stale-lease reaper can run
   inside the same loop.
4. Startup checks: refuse to start the worker when the storage upload or DB
   adapter is not configured, and log a single line with worker slots and poll
   interval. No new workflow, matrix leg, or secret in this task.
5. Commit: `vault: run the fetcher in the existing hub process`.

**Task 1.6 — Transfers API and validation (with quota stub).**
Files: `src/vault/routes.js`, `test/vaultRoutes.test.js`.

Test: with a valid session, `POST /api/vault/transfers {url}` returns 202 and a
queued transfer for a URL whose host resolves publicly (mock DNS in the test or
use a stubbed `resolveSafeTarget` through a test hook); invalid URLs give 400
`invalid_url`; a URL with credentials gives `invalid_url`; a duplicate live URL
returns the existing transfer; no session gives 401; another user's
`GET /transfers/:id` gives 404.

Steps:
1. Test first.
2. Implement the create/list/detail/cancel routes with `owner_hash` scoping.
   Quota checks are added in Task 3.2; make a `assertCanStartTransfer` function
   in `usage.js` with a permissive stub in this task, tested in M3.
3. Commit: `vault: add transfer API`.

**Task 1.7 — Vault library page.**
Files: `public/vault.html`, `public/js/vault.js`, `server.js` (route if not
served statically).

Test: a DOM-less unit test is not worth it; use `test/watchpage.test.js` as a
model if it snapshot-tests HTML, otherwise assert the page is served only for
signed-in users and includes `data-vault-app`. Then manual browser check.

Steps:
1. Add the page guarded by the same auth check as the upload page; if the page
   is static and the API enforces auth, the page itself may be public but the
   route should redirect signed-out users. Follow the existing file page's
   pattern.
2. Implement paste form, transfer list, library, actions, error mapping, and
   ticket-based playback. Poll only while active.
3. Commit: `vault: add library UI`.

**Task 1.8 — Make private files unreachable through public routes.**
Files: `server.js`, `src/api.js` (if file lookup there), tests
`test/vaultVisibility.test.js`.

Test: a private file with `visibility='private'` is not served by `/files/:name`
(404), not served by `/api/hls/...`, not listed by any public listing, and the
edge route does not cache `/vault/*` or `/vault/media/*`.

Steps:
1. Write tests using an existing file fixture helper; flip visibility on an
   existing file row.
2. Add `visibility = 'public' and deleted_at is null` to every public query
   (grep for `getFile(` call sites and classify them). For `/files/:name`, look
   up the row and require public. Do the same for HLS/storyboard by looking up
   the base file's visibility.
3. In `workers/mew-pocket-edge/index.js`, bypass the cache for `/vault/` and
   never forward a 2xx cache for it; confirm `test/edgeMedia.test.js` covers the
   new path.
4. Commit: `vault: keep private files out of public routes and cache`.

### M2 — Playback and download

**Task 2.1 — Tickets.**
Files: `src/vault/tickets.js`, `test/vaultTickets.test.js`.

Test: mint then verify; tampered payload fails; expired fails; wrong secret
fails; wrong `fid` is fine at the ticket layer but delivery rejects; secret
shorter than 32 chars throws at startup in production.

Steps:
1. Test first with a fixed secret.
2. Implement `mintTicket({fid,item,kind,exp,oid})` / `verifyTicket(token)` with
   base64url + timingSafeEqual; enforce TTL limits.
3. Commit: `vault: add signed media tickets`.

**Task 2.2 — Ticket mint endpoint.**
Files: `src/vault/routes.js`, `test/vaultRoutes.test.js`.

Test: owner gets `{url,expiresAt}` pointing at `VAULT_ORIGIN`; with the env
unset, `VAULT_ORIGIN` resolves to `PUBLIC_BASE_URL`; non-owner gets 404; a
trashed/takedown item gets 404; `kind` invalid gives 400; missing/short secret in
production fails startup.

Steps:
1. Test first.
2. Implement `POST /api/vault/files/:name/ticket`, reusing the store to verify
   ownership and item status. The delivery URL uses the configured origin, not
   the incoming `Host`; when `VAULT_ORIGIN` is blank it uses `PUBLIC_BASE_URL` and
   never hardcodes `localhost`.
3. Commit: `vault: mint playback tickets`.

**Task 2.3 — Delivery routes: verify + 307 fast path + range proxy.**
Files: `src/vault/delivery.js`, `server.js`, `test/vaultDelivery.test.js`.

Test: build the existing hub app with `registerVaultDelivery`, a fake private
storage adapter, a fake clock, and an SQLite fixture. With an unthrottled plan,
`GET /vault/media/:ticket` returns `307` whose `Location` equals the fake
`signedGetUrl` result (including signed `response-content-disposition` and
`response-content-type` values, TTL at most the ticket's remaining life and at
most 900 s); the fake storage is never read for this request. Force the proxy
(plan `delivery_bps > 0` or HLS): `Range: bytes=10-19` returns `206` with the
right `Content-Range`, a request without a range returns `200`, and malformed or
multi-range requests return `416`. `HEAD` returns 200 with no body and no
provider call. Invalid/expired/trashed/takedown tickets and non-visible files are
404. Both paths carry `Cache-Control: private, no-store`; proxied and HEAD
responses carry `nosniff`; HTML is never served inline. The storage adapter is
called only through the private signed path (`signedGetUrl` or
`signedGetRequest`), never `publicUrl`/public `resolve`. No provider call happens
for a forbidden ticket. The app starts by listening on an ephemeral port in the
test; no `VAULT_DELIVERY_PORT` or second process.

Steps:
1. Test first.
2. Implement `registerVaultDelivery(app, { secret, store, storage, env, now })`
   and mount it in the hub after body parsing and before the SPA fallback. There
   is no standalone `vault-delivery.js`; local development uses the hub. Reuse
   the account resolution of the private file route but force the signed URL
   path with `visibility: 'private'`.
3. Verify the ticket → owner plan decision is shared with §6.5. The route's
   default fast path must not turn into a proxy merely because a soft threshold
   is crossed.
4. Add a live storage smoke test gated behind `VAULT_LIVE_STORAGE=1`: sign a
   small object with the response overrides and fetch it with and without a
   `Range`, confirming the provider honours both and the direct URL is bounded by
   the ticket lifetime. This is a manual/staging check (document the command in
   the PR); if it fails, keep the feature flag off and use the proxy.
5. Commit: `vault: add ticket-gated media fast path`.

**Task 2.3b — Shareable origins must not break redirects.** Not a separate
deployment. Confirm in the staging smoke test and in ops docs that the hub's
`PUBLIC_BASE_URL`/`VAULT_ORIGIN` is the origin users actually reach (the named
tunnel in front of the hub), and that a rotated hub leg behind that name does not
invalidate already-signed storage URLs. Ticket verification has no local state.
Record the observation in the PR. No new workflow job, matrix leg, or origin.

**Task 2.4 — Inline/attachment and headers.**
Files: `src/vault/delivery.js`, `test/vaultDelivery.test.js`.

Test: `text/html`, `image/svg+xml`, and `application/octet-stream` get
`attachment`; `video/mp4` and `image/png` get `inline`; filename is RFC 5987
encoded; a name with `"` or CR/LF cannot break the header. A table-driven test
calls `deliveryHeaders` directly, then checks the same values on both the 307
`signedGetUrl` overrides and a proxied response. If the provider disables signed
response overrides, the route takes the proxy path.

Steps:
1. Test first with a table of mime types.
2. Implement `contentDisposition(name, mime)` and `deliveryHeaders(file, kind)`
   as one helper used by both the fast path and the proxy; do not duplicate the
   allowlist on either path.
3. Commit: `vault: serve safe media headers`.

**Task 2.5 — Wire the player and refresh expired tickets.**
Files: `public/js/vault.js`, `test/vaultRoutes.test.js` only if the script uses a
shared helper (it should have a tiny `fetchTicket` unit test if split out).

Steps:
1. On Play, fetch a ticket, set `<video src>`. On media `error` with an expired
   ticket, fetch a fresh ticket, restore `currentTime`, and retry once.
2. Download uses the download-kind ticket link with `download` attribute.
3. Commit: `vault: wire playback and ticket refresh`.

**Task 2.6 — HLS ticket path (optional in M2; required if playback uses HLS).**
Files: `src/vault/delivery.js`, `src/hls.js` (inspect its manifest writer first),
tests.

Steps:
1. Test with a fixture master playlist containing absolute HF presigned URLs and
   assert the served playlist has only relative ticket paths.
2. Implement rewrite for vault media: segments are `/vault/hls/<ticket>/<rel>`;
   delivery resolves the relative path against the file's derivative prefix
   stored on the row and serves each through the same private signed path.
   Reject `..` and absolute paths.
3. Commit: `vault: serve ticket-relative HLS`.

### M3 — Quotas, throttle, and lifecycle

**Task 3.1 — Atomic reserve and settlement.**
Files: `src/vault/usage.js`, `src/vault/queue.js`, `src/vault/store.js`, both DB
adapters, tests.

Test: enqueue above the monthly cap returns `quota_exceeded` and changes nothing;
two concurrent enqueues for the last byte admit exactly one; finalize charges
actual bytes and releases the reservation; failure charges `bytes_fetched` and
releases the rest; a period rollover starts a new usage row and leaves the old
one untouched; a transfer's charge lands in the period recorded at reservation.

Steps:
1. Test first. Add SQLite functions `vaultReserve`, `vaultSettle`, and the SQL
   RPCs `reserve_vault_bytes`, `finalize_vault_transfer`, `fail_vault_transfer`
   from §3; in SQLite use `BEGIN IMMEDIATE`. Add a `vault_usage` row with upsert on
   `(owner_hash, period_key)`.
2. Call the reserve inside the enqueue transaction, with
   `amount = min(plan.max_file_bytes, remaining, storage_headroom)`.
3. Settle only in finalize/fail, never in the worker's in-memory state.
4. Commit: `vault: reserve and settle fetch quota atomically`.

**Task 3.2 — Usage endpoint and start-of-transfer checks.**
Files: `src/vault/routes.js`, `src/vault/usage.js`, `test/vaultRoutes.test.js`.

Test: `GET /api/vault/usage` returns a snapshot matching the DB; `POST
/transfers` returns 403 `plan_required` when disabled, 403 `too_many_transfers`
at the plan's active limit, 403 `storage_exceeded` when full, 403
`quota_exceeded` at the hard cap, and 200 when a member has room.

Steps:
1. Test first; a helper `activeTransferCount(owner)`.
2. Call the checks in this order and put the first failure in the response code.
   Plan cancel/restore does not refund fetch quota; deleting an item reduces
   storage at purge only.
3. Commit: `vault: expose usage and enforce plan limits`.

**Task 3.3 — Optional delivery throttle (default off).**
Files: `src/vault/delivery.js`, `test/vaultThrottle.test.js`.

Test: an owner with `delivery_bps = 0` always takes the 307 fast path and never
opens a provider read, even when `fetched_bytes` is far above
`soft_fetch_bytes`. For a plan with `delivery_bps = 1 MiB/s`, the route proxies,
and a timer-injected token bucket yields an elapsed time within ±20% of
bytes/rate. The soft threshold alone does not delay: a plan with a 0 soft cap
and 0 delivery rate has no delay. A client abort stops the upstream read. Keep
the test under 1 s by injecting the clock.

Steps:
1. Test first using `createThrottle({rate, now, sleep})`.
2. Resolve plan + usage at ticket verification (cached 30 s); only a non-zero
   plan rate enters the proxy relay. Add `delivery_bps` and `soft_fetch_bytes`
   to the plan table rows; the seed migration keeps both caps at 0 for ultimate
   speed unless an admin deliberately sets `delivery_bps > 0`.
3. Record the throttle reason in the response/logging path without exposing the
   plan internals to another user.
4. Commit: `vault: make delivery throttling opt-in per plan`.

**Task 3.4 — Trash and purge.**
Files: `src/vault/store.js`, `src/db.js`, `src/adapters/supabase.js`,
`src/vault/queue.js`, `vault-worker.js`, tests.

Test: delete sets `deleted_at` and makes tickets fail; restore within the window
brings it back; a sweep past `VAULT_TRASH_DAYS` removes the object, then the rows;
a storage failure keeps the row for the next sweep; the purge never touches a
file that still has a live reference.

Steps:
1. Test first with a fake storage `remove`.
2. Add `purgeExpiredTrash(now)` to the sweeper, batched by 100, one transaction
   per item after object removal. Log object-remove failures.
3. Commit: `vault: add trash retention and purge`.

**Task 3.5 — Admin membership.**
Files: `src/vault/routes.js`, `src/adminApi.js` or a small admin check, tests.

Test: a non-admin gets 403; an admin sets plan/period; a bad plan gets 400; the
change is visible in `resolvePlan`; a `vault_events` row is written; a lapsed
period falls back to free and keeps files.

Steps:
1. Test first; reuse the admin authorization used by `src/adminApi.js` (read it
   first; do not compare a role string in two places). If it is not reusable,
   extract one helper.
2. Implement `POST /api/vault/admin/membership` and return the updated usage.
3. Commit: `vault: add admin membership control`.

**Task 3.6 — Account deletion interaction.**
Files: wherever account deletion lives (find it with grep for the existing
delete endpoint), tests.

Test: deleting an account cancels live transfers, rejects tickets immediately,
and schedules object purge for every vault file; running `purgeAccount` twice is
idempotent.

Steps:
1. Test first; reuse the purge from 3.4.
2. Wire the vault deletion into the existing account-deletion path, not a
   separate queue.
3. Commit: `vault: purge vault data on account deletion`.

### M4 — API surface for clients

**Task 4.1 — Idempotent create and duplicate detection.**
Files: `src/vault/store.js`, `src/vault/routes.js`, adapters, tests.

Test: the same `idempotencyKey` twice returns the same transfer id; a live
duplicate source returns the existing transfer without a new reservation; after
a terminal failure a new request creates a new transfer; concurrent creates with
the same key yield one row (test with the SQLite transaction).

Steps:
1. Test first; add the unique indexes from §3.
2. Implement insert-with-conflict handling in the store; the route returns the
   existing row with `{duplicate:true}`.
3. Commit: `vault: make transfer creation idempotent`.

**Task 4.2 — API token compatibility and docs.**
Files: `src/apiTokens.js` (no change expected), tests, `docs/vault-api.md`.

Test: a Bearer token created through the existing API token UI can create,
list, and cancel a vault transfer; an invalid token gives 401; a revoked token
gives 401.

Steps:
1. Test first; if the existing token middleware already guards the path, this is
   only a test.
2. Document endpoints, error codes, plan limits, and a curl example. State that
   media URLs are short-lived tickets.
3. Commit: `docs: document the vault API`.

**Task 4.3 — CLI (thin client).**
Files: `scripts/vault-cli.js` (or `bin/vault`), tests, docs.

Test: with a fake local server, `vault-cli add <url> --api-token ...` posts and
polls until terminal; `list` prints a table; `get` downloads via the ticket URL
to a file; exit codes: 0 success, 2 usage error, 3 API error.

Steps:
1. Test first using `node --test` with an injected `fetch`.
2. Implement with only Node built-ins (no yargs/commander). At most 200 lines.
3. Commit: `feat: add a vault CLI`.

**Task 4.4 — Sync polling for apps.**
Files: `src/vault/routes.js`, docs, tests.

Test: `GET /api/vault/items?since=<iso>` returns only items changed after the
stamp with a stable `updated_at` cursor; invalid stamps are 400; pagination
does not skip rows.

Steps:
1. Test first; use `(updated_at, id)` keyset pagination.
2. Commit: `vault: add incremental item sync`.

Do not start OAuth device authorization in this milestone. It is M6 and only if
device apps are actually being built.

### M5 — Torrents and RSS (gated)

Gate checklist before Task 5.1 — all must be true and recorded in this plan:
legal review signed off, egress isolation available on the existing hub,
`VAULT_TORRENT_ENABLED=1` set deliberately, and a bounded local temp directory
whose leftover files disappear when the runner rotates (or are removed by the
next startup sweep). If any is false, stop; do not build.

**Task 5.1 — Torrent worker skeleton with aria2c and no seeding.**
Files: `src/vault/torrent.js`, `vault-worker.js`, tests (skip when `aria2c` is
absent, but unit-test args and path handling).

Test: `torrentArgs({dir})` includes `--seed-time=0`, DHT/PEX/LPD off; a torrent
containing `../evil` is sanitized or rejected; a 100 MB limit aborts and cleans
the temp dir; failure removes the temp dir.

Steps:
1. Tests first for the pure parts; integration test marked skip when the binary
   is missing.
2. Implement process spawn with `spawn('aria2c', args, {stdio})`, a size-capped
   temp dir per transfer under `os.tmpdir()` (never the repo or a user path), a
   total timeout, and cleanup in `finally`. A SIGKILL can leave files on the
   runner, but the runner is discarded at rotation and startup sweeps the prefix;
   document that the torrent path is the one place a temp file is unavoidable.
   Enqueue the resulting files as one item with the same quota checks.
3. Commit: `vault: add no-seed torrent downloads (flagged)`.

**Task 5.2 — Add torrent/magnet ingestion to the API.**
Files: `src/vault/fetch.js`, `src/vault/routes.js`, tests.

Test: a `.torrent` URL is detected by `content-type` or `.torrent` extension and
routed to the torrent worker only when the flag is on; with the flag off it
fails `torrents_disabled`; a magnet link is rejected with `torrents_disabled`
when off.

Steps:
1. Test first.
2. Accept a magnet only with the flag on. Never pass a magnet to the HTTP fetch
   path.
3. Commit: `vault: accept torrent sources behind a flag`.

**Task 5.3 — RSS feeds.**
Files: `src/vault/feed.js`, `src/vault/queue.js`, `src/db.js`,
`src/adapters/supabase.js`, migration `016-vault-feeds.sql`, tests.

Test: parse a fixture RSS/Atom feed with enclosures; first poll enqueues new
items; second poll dedupes by guid; a feed over quota stops without marking
items seen; a feed `<link>` pointing at a private address is blocked; malformed
XML is a feed error, not a crash; per-poll caps hold.

Steps:
1. Test first; choose the parser now (add `fast-xml-parser` only after checking
   its license and version, or write a narrow XML tokenizer if the dependency is
   rejected). Keep parsing in a tested module.
2. Add feed tables and CRUD routes (`/api/vault/feeds`), a worker poll loop,
   and `next_attempt_at` backoff on feed failure.
3. Commit: `vault: add RSS auto-download`.

### M6 — WebDAV and device authorization

**Task 6.1 — Read-only WebDAV.**
Files: `src/vault/webdav.js`, `src/vault/delivery.js` (mount), tests,
`docs/vault-webdav.md`.

Test: OPTIONS lists DAV; PROPFIND depth 1 returns the user's items only; GET
ranges work and honor an admin-set `delivery_bps`; a non-owner path is 404;
Basic auth requires a token (use an app-specific API token); invalid auth 401
with `WWW-Authenticate`.

Steps:
1. Test first with a minimal WebDAV XML assertion.
2. Implement only PROPFIND, GET, HEAD, OPTIONS; no PUT/DELETE. Mount it from
   `registerVaultDelivery` in the existing hub app, on the same origin and behind
   the same owner checks; it cannot use the unauthenticated 307 fast path.
   Resolve auth to a user and owner scope.
3. Commit: `vault: add read-only WebDAV`.

**Task 6.2 — OAuth 2.0 device flow (only with a real device client).**
Files: auth module + tests; migration for device codes and refresh tokens.

Test: initiate returns a code and a verification URL; polling follows the RFC
8628 errors (`authorization_pending`, `slow_down`, `expired_token`); approving
with a signed-in user issues a token scoped to vault; refresh rotates; revoking
a token invalidates it.

Steps:
1. Only start when Task 0 of this milestone is a real device client that needs
   it; otherwise cancel the task. Test first.
2. Implement against the existing session auth; do not invent a parallel login.
3. Commit: `vault: add OAuth device authorization`.

---

## 12. Milestones and exit criteria

| Milestone | Ships | Exit criteria |
| --- | --- | --- |
| M0 | schema, plans, flags | migration applies to a scratch DB; `npm test` green; no vault route when disabled; diff touches no new workflow, job, or matrix leg |
| M1 | URL fetch → private library, list/cancel UI | one real URL fetched to HF and listed; quota + owner scoping tests; private rows absent from public routes; the committed source-read benchmark (median of 3, same host) shows the ranged path at least 1.8× one stream, and staging ingest throughput is recorded; memory stays under the §5.2 bound, and a worker stopped mid-transfer is re-claimed by the next existing hub leg; the existing hub leg runs it with `VAULT_WORKER_ENABLED=1` and `catbox-fleet.yml` is unchanged |
| M2 | playback and download | a 1 GB MP4 range-seeks in a browser; HTML/SVG downloads as attachment; tickets expire and are refreshable; an unthrottled download uses the 307 redirect (not the hub), and the live storage smoke test proves signed response overrides and Range support; no public URL is ever logged or needed by the client |
| M3 | caps, opt-in throttle, trash, admin | quota races proven; the default plan path stays unthrottled and fast; an opt-in `delivery_bps > 0` plan is measured; purge reclaims storage; admin can set a plan |
| M4 | API, CLI, sync | a token-created transfer and download work from the CLI; sync is keyset-correct |
| M5 | torrents, RSS (only if gate passes) | no seeding; path traversal test; quarantine on failure; feed dedupe |
| M6 | WebDAV, device auth | read-only mount works; OAuth flow passes RFC 8628 error cases |

Definition of done for the whole feature: every item in §1 is covered by a
test or an explicit note; a fresh install from `schema.sql` plus
`supabase/migrations/015-vault-core.sql` passes the same suite as an upgraded
one; a private file can never be fetched by an unauthenticated request; deleting
an account removes its objects.

---

## 13. Operations, rollout, and rollback

**Rollout.** Flags first: deploy code with `VAULT_ENABLED=0`; run the migration;
then set `VAULT_ENABLED=1` on the existing hub job. There is no separate delivery
origin to stand up: leave `VAULT_ORIGIN` blank so tickets use `PUBLIC_BASE_URL`,
verify the hub's `/healthz`, and keep `VAULT_REDIRECT_DELIVERY=1`. Set
`VAULT_WORKER_ENABLED=1`, `VAULT_WORKER_ID`, concurrency, part size, and range
parallelism in the existing hub leg's env (or the equivalent env of the existing
persistent process if one is already deployed). This adds env keys/secrets to
existing jobs only; it must not add a workflow, a job, or a matrix leg. Start
with `VAULT_WORKER_CONCURRENCY=1` on the hub and a manual test, then enable the
vault page for the operator (allowlist env or plan membership). Only after a week
of clean operation enable it for all signed-in users. There is no payment gate
in v1; "plans" are administrative.

**Monitoring.** Log per transfer: claim id, item, attempt, bytes, duration,
fetch mode (ranged/stream), range retries, code; log per delivery: 307 vs proxy,
bytes, throttle state, ticket-failure count. Alert on: queued rows present and
no successful claim for 15 min across hub legs (not merely 10 min in one
process, because legs legitimately rotate); failed transfer rate > 10% over 15
min; leases expiring repeatedly for the same id; storage errors; 5xx on the
delivery origin. Store counts, not content. Reuse the existing hub/watchman logs;
do not add a metrics stack in v1. A tiny admin query
(`select state, count(*) from vault_transfers group by state`) is sufficient for
the first weeks.

**Rollback.** Set `VAULT_WORKER_ENABLED=0` and `VAULT_ENABLED=0` to stop new
transfers and hide routes. Delivery of existing tickets continues until they
expire, so rotate `VAULT_URL_SECRET` to revoke all tickets (they fail rather
than redirect). Set `VAULT_REDIRECT_DELIVERY=0` to force the proxy path without
a deploy if signed URLs misbehave. In-flight leases expire and are retried when
a worker is enabled again; already-uploaded multipart parts are aborted by the
worker and never finalized from memory. The migration is additive; do not drop
tables on rollback. Files already stored are private and inert. If a bad deploy
wrote rows, mark the affected transfers failed via SQL rather than deleting
tables.

**Secrets and env.** `VAULT_URL_SECRET` (≥32 random bytes, rotate to revoke
tickets), `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, HF storage credentials;
non-secret runtime config: `VAULT_ORIGIN` (blank), `VAULT_WORKER_ID`,
`VAULT_REDIRECT_DELIVERY`. `VAULT_ALLOW_PRIVATE` is tests only. Never log any
of them; never commit them. The hub route and the worker share the same DB and
storage credentials because they run on the same leg. Do not copy this secret
into a second deployment just to make the old two-process design work.

**What "persistent" means in this repo.** Nothing vault-related needs to stay
up beyond the existing jobs. The hub is the origin and runs the worker in its
own process; the Supabase leg and hub leg still rotate every few hours. That is
acceptable because tickets are stateless HMACs and the queue is durable with
Postgres claims/leases. The 5–6 h rotation is a retry event, not a data-loss
event: a process that stops mid-transfer leaves an expiring lease, and the next
hub leg reclaims it and starts the whole transfer again (S3 multipart uploads
cannot resume across sessions). Verify before M1's exit by stopping the hub
during a transfer and confirming a later hub picks the row up and no partial
file row appears. Do not run a separate long-lived delivery service, do not add
a "vault" job, and do not put the worker in a new Actions workflow. If the
rotation cadence changes, the lease and heartbeat defaults still apply; tune
`VAULT_LEASE_MS` above the heartbeat interval rather than assuming a fixed
runner lifetime.

**Backups.** Supabase backups cover metadata; HF object durability is the
provider's. Vault files are not backed up elsewhere. State that in the UI
("stored in your private library; deleting the account deletes them") so users
do not treat it as archival storage.

---

## 14. Open questions

1. **Plan limits and prices.** §3's numbers are a starting point for
   implementation; finance/pricing decides final values. The code must read them
   from `vault_plans`, not from constants.
2. **Real ingest throughput.** The source-read benchmark target is ≥1.8× a
   single stream on a range-capable source on the same host. End-to-end ingest
   also depends on the HF multipart PUTs, so record that number separately on a
   staging transfer. A 1 GB transfer on a busy Windows hub runner may not reach
   1.8×; measure at M1 with the benchmark from §11 Task 1.2 and record the
   source, size, runner, and PUT throughput. If the runner's network or the
   source caps parallelism, tune `VAULT_RANGE_CONCURRENCY`, part size,
   `VAULT_PART_CONCURRENCY`, and `VAULT_WORKER_CONCURRENCY` before adding any
   architecture. Do not add a job to chase a number; non-range sources are
   single-stream by nature.
3. **Throttle scope, if ever enabled.** Default delivery is unthrottled. An
   admin-set `delivery_bps > 0` turns on the per-process token bucket for all
   ticket kinds (download included). With the hub as the only origin this is one
   bucket; if more than one hub serves tickets, decide whether to enforce globally
   or state the limitation. WebDAV is M6 and would use the same helper.
4. **Plans and the existing `premium` tier.** The existing tables are ad-based
   watch history; this plan keeps vault entitlements in `vault_memberships`.
   If product wants one entitlement system, decide before M3 and migrate;
   do not half-merge.
5. **Signed-URL exposure on the fast path.** The 307 gives the client a
   short-lived private-object URL, and that URL is a bearer credential until it
   expires (at most min(ticket remaining, 900 s)). Logs must not print it. Decide
   whether that risk is acceptable for your threat model; the existing
   `VAULT_REDIRECT_DELIVERY=0` switch and a lower max TTL are the fallbacks.
   Confirm the live storage smoke test before enabling the flag for users.
6. **HLS for vault.** Reusing the derivative/HLS pipeline may write presigned
   URLs into manifests. Inspect `src/hls.js` at implementation time; if
   rewriting is complex, ship progressive-only in M2 and treat HLS as a
   follow-up.
7. **Source allowlist vs open web.** Open URL fetch is the put.io behavior, but
   a source deny-list (adult, malware, known piracy hosts) may be required in
   your jurisdiction or by your host. Build it as a small deny-list check in
   `ssrf.js` that can be added without touching the workflow.
8. **Torrent and RSS legal posture.** If the gate in M5 is not passed, leave the
   flags off and do not ship. This is a product decision, not a code one.
9. **Sign-in gating.** M1 exposes the library only to signed-in users; whether
   anonymous users can even see the page is a product call. The API must be
   gated regardless.
10. **Whether "same as put.io" includes public links.** This plan says no
    (private at rest and in delivery). If public sharing is wanted, it is a new
    `visibility='public'` state with a share token and needs its own abuse
    review; the schema can grow into it, but do not sneak it into M1.
11. **Worker placement if the hub leg is the bottleneck.** Hub is the default
    because it is always running and holds the delivery routes. If measured
    ingest throughput is below expectation, the only permitted escalation is
    enabling the same in-process worker on an already-running fleet process
    (for example an existing persistent bot worker) with the same env; never a
    new workflow, job, or matrix leg. Record the choice only after the M1
    benchmark.



