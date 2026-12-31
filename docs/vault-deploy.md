# MewPocket Vault — migration and deploy notes

Status: M0 deploy notes (Task 0.5). The vault is off by default.

## Database

The vault schema is in two places that must match:

- `supabase/migrations/015-vault-core.sql` — Postgres migration, applied by the
  `Apply committed migrations` step of `.github/workflows/catbox-fleet.yml`.
- `infra/supabase/schema.sql` — full schema clone, includes the same vault
  section (tables, indexes, seed rows, functions, row-level security).

SQLite gets the same tables from `src/db.js` at bootstrap (`db.init()`).

The migration is additive and safe to re-run: all statements use
`if not exists` / `on conflict do nothing`.

### Apply the migration

Locally (scratch database; do not point this at production without an explicit
go-ahead):

```bash
cd supabase
./remote.sh push migrations/015-vault-core.sql
```

In production the fleet workflow applies new files in `supabase/migrations/`
on the next session run and records them in `public._schema_migrations`.

### Applied migrations and current check state

- `015-vault-core.sql` is applied to production
  (`https://supabase.mew-pocket.de5.net`). It was first pushed without the
  trailing `enable row level security` lines; they were added and the corrected
  file was pushed as the same migration id. Both vault sections in
  `infra/supabase/schema.sql` and `supabase/migrations/015-vault-core.sql` are
  identical.
- `016-vault-rpc-updates.sql` re-applies the corrected `claim_vault_transfer`
  (expired-lease reclaim for `fetching`, `uploading`, `finalizing`) because
  production applied 015 before the reclaim fix. Push it with the same
  `remote.sh push` command before enabling `VAULT_WORKER_ENABLED=1`.
- `019-vault-album-publish.sql` adds `files.album_shared`, reconciles old
  public-vault rows into the album-shared model, and creates the atomic
  `publish_vault_files_to_album` RPC used by the vault picker. Apply it before
  deploying the matching hub so publishing works on Supabase.
- `020-library-performance.sql` adds the `idx_files_owner_uploaded` index and
  the `library_stats` / `album_file_counts` aggregate RPCs used by the paged
  dashboard and album counts. The hub falls back to slower queries if it is not
  applied yet, so it can be deployed before or after the schema change.
- Scratch Postgres apply: not available in this checkout (`psql` and Docker are
  absent). SQLite tests exercise the same store contract; Postgres parity is
  covered by `test/vaultPlans.test.js` file comparison.

### Gate decisions (M5 and M6.2)

- **M5 torrents / RSS:** magnet links are supported through the WebTorrent
  library (BitTorrent v1/v2 hashes, TCP peers; uTP is off). RSS is not built.
  The hub needs outbound TCP and UDP for peer and tracker traffic; if those
  ports are blocked, magnet transfers fail as `source_unavailable`.
- **M6.2 OAuth device flow:** cancelled. There is no real device client to
  authorize; personal API tokens cover CLI and WebDAV access.
- **Task 2.6 HLS (optional):** not implemented. Vault playback uses
  progressive `stream` tickets; the ticket route rejects `hls` with
  `invalid_kind`.

## Environment variables

Add these to the hub leg environment (all optional; defaults keep the vault
off):

| Variable | Default | Effect |
| --- | --- | --- |
| `VAULT_ENABLED` | unset | `1` registers `/api/vault/*` routes in `server.js`. Unset gives a plain 404. |
| `VAULT_WORKER_ENABLED` | unset | `1` starts the in-process transfer worker in the hub (Task 1.5). |
| `VAULT_ALLOWED_PORTS` | `80,443` | Source-fetch port allowlist used by the SSRF guard. |
| `VAULT_ALLOW_PRIVATE` | unset | Tests only. `1` lets the SSRF guard fetch loopback/private addresses. Never set in production. |

## Rollout order

1. Apply `015-vault-core.sql` to the database.
2. Deploy the hub with `VAULT_ENABLED=1` (API routes, worker still off).
3. After the M1 fetch/upload/worker tasks land, add `VAULT_WORKER_ENABLED=1`.
4. Only then expose the vault page (`public/vault.html`).
