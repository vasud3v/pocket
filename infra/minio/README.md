# Owned S3 Storage (MinIO) Setup for MewPocket

Run your own Catbox-style disk storage backend alongside existing Hugging Face buckets.

## 1. Start MinIO on your storage server
```bash
export MINIO_ROOT_USER="admin"
export MINIO_ROOT_PASSWORD="change-this-long-random-password"
docker compose -f infra/minio/docker-compose.yml up -d
```

MinIO listens only on `127.0.0.1:9000` (S3 API) and `127.0.0.1:9001` (web console). Put Caddy, Nginx, or a Cloudflare Tunnel in front with TLS (e.g. `https://s3.yourdomain.com`).

## 2. Create buckets
Create two buckets in the MinIO console (or with `mc`):
- `mewpocket-public` — set access policy to **anonymous download** (`download`)
- `mewpocket-private` — keep **private** (served only via signed Vault/app tickets)

Create a dedicated access key pair (avoid using the root credentials in production).

## 3. Add `HUB_S3_ACCOUNTS` secret in GitHub
In `vasud3v/pocket` → **Settings → Secrets and variables → Actions → New repository secret**:
- Name: `HUB_S3_ACCOUNTS`
- Value (set `quotaBytes` to ~85–90% of usable disk space):
```json
[
  {
    "id": "owned-pub",
    "bucket": "mewpocket-public",
    "endpoint": "https://s3.yourdomain.com",
    "publicBase": "https://s3.yourdomain.com",
    "publicUrlStyle": "path",
    "region": "us-east-1",
    "visibility": "public",
    "accessKey": "YOUR_ACCESS_KEY",
    "secret": "YOUR_SECRET_KEY",
    "quotaBytes": 1932735283200
  },
  {
    "id": "owned-priv",
    "bucket": "mewpocket-private",
    "endpoint": "https://s3.yourdomain.com",
    "region": "us-east-1",
    "visibility": "private",
    "accessKey": "YOUR_ACCESS_KEY",
    "secret": "YOUR_SECRET_KEY",
    "quotaBytes": 1932735283200
  }
]
```

## 4. Restart the hub
`S3_ACCOUNTS` defaults to priority `10` (vs Hugging Face at `0`), so:
- All **new** `> 20 MB` and Vault uploads automatically go to your owned MinIO server.
- Existing **Hugging Face** files keep serving as fallback and never break.
- Small `≤ 20 MB` files continue using Discord at zero disk cost.
