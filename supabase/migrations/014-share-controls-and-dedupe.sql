-- Non-breaking schema additions for Phases 2 & 3:
--   - SHA-256 content deduplication lookup
--   - Share controls (expiry, password hash, burn-after-read, download count)

alter table if exists public.files
  add column if not exists sha256 text,
  add column if not exists expires_at timestamptz,
  add column if not exists password_hash text,
  add column if not exists burn_after_read boolean not null default false,
  add column if not exists consumed_at timestamptz,
  add column if not exists download_count integer not null default 0;

create index if not exists idx_files_sha256 on public.files (sha256)
  where sha256 is not null;

create index if not exists idx_files_expires_at on public.files (expires_at)
  where expires_at is not null;
