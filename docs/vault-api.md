# Vault API

All routes live under `/api/vault` and are registered only when
`VAULT_ENABLED=1`. Every route needs a signed-in session cookie **or** a
personal API token (`Authorization: Bearer <token>` or `X-API-Key: <token>`).
All reads and writes are scoped to the owner; another owner's ids return 404.

Errors use `{ "error": { "code": "...", "message": "..." } }` with the HTTP
statuses listed below. Rate limiting is the hub's normal per-user limiter.

## Transfers

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/transfers` | Body `{ url, name? }`. Returns 202 with `{ transfer, item }`. Duplicate live source or repeated `Idempotency-Key` returns 200 `{ duplicate: true, transfer, item }` and creates nothing. |
| `GET` | `/transfers` | Last 100 transfers for the owner. `source_url` is masked (query string removed) unless `?full=1`. |
| `GET` | `/transfers/:id` | One transfer. `?full=1` shows the unmasked source URL. |
| `DELETE` | `/transfers/:id` | Cancel. 202 `{ state: "cancelling" }` or `"cancelled"`; 409 if already finished. |

Transfer states: `queued`, `fetching`, `uploading`, `finalizing`, `done`,
`failed`, `cancelled`.

Common transfer errors: `invalid_url` (400), `invalid_name` (400), `forbidden`
(403), `plan_required` (403), `quota_exceeded` (403), `storage_full` (403),
`too_many_transfers` (429), `not_found` (404).

## Items

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/items` | Query: `q` (title search), `trashed=1` (trash view), `limit` (1..100), `since` (epoch ms or ISO date), `cursor` (opaque `updated_at:id` token). Returns `{ items, nextCursor }`. |
| `GET` | `/items/:id` | One item with its files and active transfer. 404 if missing or trashed. |
| `PATCH` | `/items/:id` | Body `{ title }`. Renames the item and its display title. |
| `DELETE` | `/items/:id` | Soft-delete to trash, cancel any live transfer, queue refund. 202. |
| `POST` | `/items/:id/restore` | Restore from trash within `VAULT_TRASH_DAYS` (default 30). 404 when not trashed, 409 when the window has passed. |
| `POST` | `/items/:id/publish` | Add selected item files to an owned album. Body `{ albumShort, fileNames? }` or `{ newAlbum: { title, description? }, fileNames? }`. Omitted `fileNames` means all live files; an explicit empty array is 400 `invalid_selection`. Returns `{ files, added, alreadyInAlbum, albumShort, albumTitle, albumFileCount, albumUrl, url }`. |

## Albums

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/albums` | The caller's albums with `fileCount`, newest first. |
| `GET` | `/albums/:short/files` | File names currently linked to an owned album. 404 for another owner's album. |

Vault files stay private at rest (`visibility=private`) and keep working through
vault tickets after publishing. Album membership sets `files.album_shared` so
the public album and `/files/:name` can serve them; removing the file from its
last album, trashing the item, or deleting the album clears that flag, blocks
public access immediately, and leaves the Vault item intact. Album capacity
(`album_max_files`, default 500) is enforced atomically, and publishing never
partially applies on validation or capacity failure. Errors: `invalid_album`
(400), `invalid_selection` (400), `album_full` (413), `not_found` (404).

Sync clients call `GET /items?since=<last sync time>&limit=100`, then follow
`nextCursor` with `since` unchanged until `nextCursor` is null. An invalid
`since` returns 400 `invalid_cursor`. Trash auto-purge runs in the worker after
`VAULT_TRASH_DAYS`.

## Usage and plans

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/usage` | `{ plan, membership, fetchedBytes, reservedBytes, storageUsedBytes, storageFreeBytes, limits }` for this period. |
| `GET` | `/plans` | Public plan catalog seeded by migration 015. |

## Tickets

`POST /files/:name/ticket` with body `{ kind: "stream" | "download" }` returns
`{ url, expiresAt, kind }`. The URL is `/vault/media/<ticket>` on the public
origin. Tickets are HMAC-signed, owner-bound, short lived (`VAULT_TTL_SECONDS`,
default 600, max 3600) and not stored. `hls` is rejected with 400 `invalid_kind`
because HLS delivery is not enabled for vault items; use `stream`. Ticket for a
file that is not a live private vault file returns 404.

## Admin

`POST /admin/membership` (admin session only, not API tokens) with body
`{ username, plan, periodEnd }`. `plan` must be `free`, `plus`, or `unlimited`;
`periodEnd` is epoch ms or ISO date in the future. Returns 200
`{ membership, usage }`; 400 `invalid_plan` / `invalid_period_end`; 403
`forbidden`; 404 `not_found`.

## Tokens

Create and revoke personal tokens with the existing `/api/tokens` routes
(session only). Use a token as `Authorization: Bearer <token>` for the vault
API, the CLI, and WebDAV. Revoked or invalid tokens get 401.

## CLI

`scripts/vault-cli.js` uses only Node built-ins. Set `VAULT_API_URL` (for
example `https://mewpocket.example`) and `VAULT_API_TOKEN` (or pass
`--api-url` / `--api-token`).

```
node scripts/vault-cli.js add <url> [--name N]   # queue and poll to done/failed
node scripts/vault-cli.js list                   # tab-separated items
node scripts/vault-cli.js get <file> <out>       # download through a ticket
node scripts/vault-cli.js cancel <transfer-id>
node scripts/vault-cli.js usage
```

Exit codes: 0 success, 2 usage/config error, 3 API or transfer failure.

## Deferred scope

- **Torrents / RSS (M5):** magnet links are supported (BitTorrent v1/v2
  hashes). RSS feeds are not built. A torrent with several files saves its
  largest file, or the file whose name matches the optional `name` field. Bugs
  and incomplete sources still end as `source_unavailable`.
- **OAuth device flow (M6.2):** cancelled. No real device client exists; use
  personal API tokens instead.
- **HLS (Task 2.6, optional):** not implemented. Players use progressive
  streaming tickets; ticket kind `hls` returns 400 `invalid_kind`.
