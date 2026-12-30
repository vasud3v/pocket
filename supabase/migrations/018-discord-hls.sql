-- 018-discord-hls.sql
-- Stores Discord-backed HLS multi-quality video segments so Hugging Face
-- can act as temporary encoding staging and be reclaimed once all segments
-- are verified in Discord.

create table if not exists public.discord_hls_segments (
  id             bigserial primary key,
  file_name      text not null references public.files(name) on delete cascade,
  quality        integer not null,
  seg_index      integer not null,
  duration_sec   real not null,
  size_bytes     bigint not null,
  bot_id         text not null,
  channel_id     text not null,
  message_id     text not null,
  attachment_id  text,
  cdn_url        text,
  cdn_expires_at bigint,
  created_at     bigint not null default (extract(epoch from clock_timestamp()) * 1000)::bigint,
  unique (file_name, quality, seg_index)
);

create index if not exists idx_dhs_file_q
  on public.discord_hls_segments (file_name, quality, seg_index);

alter table public.discord_hls_segments enable row level security;
