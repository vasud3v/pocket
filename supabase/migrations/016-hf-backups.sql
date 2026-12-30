-- 016-hf-backups.sql
-- Idle-time Hugging Face / owned S3 -> Discord chunked backup manifest tables
-- with atomic multi-spoke claiming via FOR UPDATE SKIP LOCKED.

create table if not exists public.hf_backups (
  file_name       text primary key,
  account_id      text not null,
  object_key      text not null,
  visibility      text not null default 'public' check (visibility in ('public', 'private')),
  size_bytes      bigint not null default 0,
  sha256          text,
  chunk_size      integer not null default 8388608,
  chunk_count     integer not null default 0,
  encrypted       boolean not null default false,
  state           text not null default 'pending' check (state in ('pending', 'running', 'verified', 'failed', 'skipped')),
  lease_owner     text,
  lease_until     bigint not null default 0,
  attempts        integer not null default 0,
  last_error      text,
  verified_at     bigint,
  updated_at      bigint not null default (extract(epoch from clock_timestamp()) * 1000)::bigint
);

create index if not exists idx_hf_backups_claim
  on public.hf_backups (state, lease_until, size_bytes);

create table if not exists public.hf_backup_chunks (
  file_name           text not null references public.hf_backups(file_name) on delete cascade,
  chunk_index         integer not null,
  discord_channel_id  text not null,
  discord_message_id  text not null,
  bot_id              text,
  byte_size           integer not null,
  plain_size          integer not null,
  chunk_sha256        text not null,
  iv                  text,
  auth_tag            text,
  created_at          bigint not null default (extract(epoch from clock_timestamp()) * 1000)::bigint,
  primary key (file_name, chunk_index)
);

-- Atomic multi-spoke claim: picks smallest pending/expired-lease backup first.
create or replace function public.claim_hf_backup(
  p_worker text,
  p_lease_ms bigint default 120000,
  p_max_attempts integer default 5
) returns setof public.hf_backups language plpgsql as $$
declare
  v_now bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
  return query
  with candidate as (
    select file_name
      from public.hf_backups
     where (
       state = 'pending'
       or (state = 'running' and lease_until < v_now)
     )
       and attempts < p_max_attempts
     order by size_bytes asc, updated_at asc
     limit 1
     for update skip locked
  )
  update public.hf_backups b
     set state = 'running',
         lease_owner = p_worker,
         lease_until = v_now + p_lease_ms,
         attempts = b.attempts + 1,
         updated_at = v_now
    from candidate c
   where b.file_name = c.file_name
   returning b.*;
end;
$$;
