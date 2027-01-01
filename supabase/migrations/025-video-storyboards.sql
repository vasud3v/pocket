-- 025-video-storyboards.sql
-- Stores persistent Discord-backed storyboard sprite sheet metadata so album
-- thumbnails and hover scrub previews survive every hub restart forever
-- with zero HF storage and zero image blobs inside Supabase.

create table if not exists public.video_storyboards (
  id             bigserial primary key,
  file_name      text not null references public.files(name) on delete cascade,
  sheet_index    integer not null default 0,
  cols           integer not null default 5,
  rows           integer not null default 5,
  frame_count    integer not null default 0,
  duration_sec   real not null default 0,
  interval_sec   real not null default 0,
  version        text,
  bot_id         text not null,
  channel_id     text not null,
  message_id     text not null,
  attachment_id  text,
  cdn_url        text,
  cdn_expires_at bigint,
  size_bytes     bigint not null default 0,
  created_at     bigint not null default (extract(epoch from clock_timestamp()) * 1000)::bigint,
  unique (file_name, sheet_index)
);

create index if not exists idx_video_storyboards_file
  on public.video_storyboards (file_name, sheet_index);

create index if not exists idx_video_storyboards_expiry
  on public.video_storyboards (cdn_expires_at);

alter table public.video_storyboards enable row level security;
revoke all on table public.video_storyboards from public, anon, authenticated;
grant all on table public.video_storyboards to service_role;
grant usage, select on sequence public.video_storyboards_id_seq to service_role;
