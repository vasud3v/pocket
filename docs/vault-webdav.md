# Vault WebDAV (read-only)

Mounted on the hub at `/vault/dav` (inside `registerVaultDelivery`) and
proxied by the edge worker through the existing `/vault/` rule. It is
read-only: `OPTIONS`, `PROPFIND`, `GET`, and `HEAD` only.

## Auth

HTTP Basic with a personal API token as the **password**; the username is
ignored. Create a token at `/api/tokens` (session) or in the dashboard, then:

```
curl -u me:<token> -X PROPFIND -H "Depth: 1" https://hub.example/vault/dav/
```

Missing or invalid credentials return 401 with
`WWW-Authenticate: Basic realm="MewPocket Vault"`.

## Methods

- `OPTIONS /vault/dav/` returns 200 with `DAV: 1`, `MS-Author-Via: DAV`, and
  `Allow: OPTIONS, PROPFIND, GET, HEAD`.
- `PROPFIND /vault/dav/` with `Depth: 1` (default) returns 207 multistatus: the
  collection plus one file entry per ready, non-trashed, non-takedown file the
  token owner holds. `Depth: 0` returns only the collection. `PROPFIND` on a
  file path returns that file or 404.
- `GET /vault/dav/<file-name>` streams the file through the hub (never a CDN
  redirect), with `Content-Disposition: attachment`, `Accept-Ranges: bytes`,
  single-range `Range` support (206 / 416), and throttling for plans with a
  delivery cap.
- `HEAD` returns the same headers with the stored size.
- Any other method (`PUT`, `DELETE`, `MKCOL`, `MOVE`, ...) returns 405 with
  `Allow`.

Files are addressed in a flat namespace by vault file name; other owners'
files and trashed/taken-down items return 404. Responses set
`Cache-Control: private, no-store`.

## Limits and notes

- Read-only by design. Upload, delete and rename stay in the vault web UI/API.
- Only live private vault files are visible; public hub files are not exposed.
- No OAuth device flow (M6.2 cancelled); use tokens.
