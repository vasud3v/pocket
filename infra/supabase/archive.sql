-- Telegram cold archive — Postgres schema for the cloned Supabase project.
--
-- Apply once, next to infra/supabase/schema.sql:
--   psql "$SUPABASE_DB_URL" -f infra/supabase/archive.sql
-- or paste it into the Supabase SQL editor.
--
-- The archive is a SEPARATE concern from the file-sharing tables: these tables
-- only ever describe where a copy of the bytes lives on Telegram. `files` is read
-- by the scanner and never written by anything in src/archive.
--
-- Safe to re-run: every statement is IF NOT EXISTS.

create table if not exists archive_blobs (
  -- sha256 of the blob's bytes. Identity is the content, not the file name, so
  -- three re-uploads of the same video are one row here with three sources.
  blob_id      text primary key,
  size         bigint      not null,
  mime         text        not null default 'application/octet-stream',
  state        text        not null default 'pending',
  attempts     integer     not null default 0,
  last_error   text,
  parts        integer     not null default 0,
  part_size    bigint      not null default 0,
  encrypted    boolean     not null default false,
  ladder_state text,
  created_at   bigint      not null,
  verified_at  bigint
);
create index if not exists idx_archive_blob_state on archive_blobs (state);

-- Every place the bytes can be read from: a `files` row, or an orphan found by
-- crawling Discord/HuggingFace after a metadata loss.
create table if not exists archive_sources (
  name       text primary key,
  blob_id    text references archive_blobs (blob_id) on delete set null,
  storage    text        not null,
  source_ref text,
  reachable  boolean     not null default true,
  scanned_at bigint      not null
);
create index if not exists idx_archive_source_blob on archive_sources (blob_id);

-- One row per Telegram message. This is the recovery path: the bytes live in the
-- channel, keyed by (channel_id, message_id); access_hash is refreshed on read
-- because file references expire.
create table if not exists archive_parts (
  blob_id     text    not null,
  part_no     integer not null,
  channel_id  text    not null,
  message_id  bigint  not null,
  access_hash text,
  size        bigint  not null,
  sha256      text,
  created_at  bigint  not null,
  primary key (blob_id, part_no)
);

-- Transcoded renditions (the 2160p…360p ladder), each its own Telegram copy.
create table if not exists archive_renditions (
  blob_id   text    not null,
  height    integer not null,
  codec     text    not null default 'h264',
  container text    not null default 'mp4',
  size      bigint  not null default 0,
  part_blob text,
  hls       boolean not null default false,
  primary key (blob_id, height, codec)
);

-- Crawler pagination per scope ('files', 'discord:<channel>', 'hf:<account>').
create table if not exists archive_cursors (
  scope      text primary key,
  cursor     text,
  updated_at bigint not null
);

-- Optional but recommended: the keep-alive and uploader both need the session and
-- channel registry. Kept out of this file on purpose — sessions are secrets and
-- belong in GitHub Secrets, not in a SQL file that gets committed.
