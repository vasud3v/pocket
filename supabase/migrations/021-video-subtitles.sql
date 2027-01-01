-- 021-video-subtitles.sql
-- TinyASR & embedded subtitles table with Postgres full-text search index.
-- Stores WebVTT captions (~40-100 KB per hour of video) and paragraph-formatted
-- transcripts directly in Supabase for instant playback and spoken-word search.

create table if not exists public.video_subtitles (
  id              bigserial primary key,
  file_name       text not null references public.files(name) on delete cascade,
  lang            text not null default 'und',
  label           text not null default 'Auto',
  source          text not null default 'tinyasr'
                  check (source in ('embedded', 'tinyasr', 'uploaded', 'wasm')),
  status          text not null default 'pending'
                  check (status in ('pending', 'running', 'ready', 'no_speech', 'failed')),
  vtt_content     text,
  transcript_text text,
  search_vec      tsvector generated always as (
                    to_tsvector('simple', coalesce(transcript_text, ''))
                  ) stored,
  speech_ratio    real,
  word_count      integer not null default 0,
  duration_s      integer not null default 0,
  engine_version  text,
  locked_by       text,
  locked_at       bigint,
  attempts        integer not null default 0,
  last_error      text,
  created_at      bigint not null default (extract(epoch from clock_timestamp()) * 1000)::bigint,
  updated_at      bigint not null default (extract(epoch from clock_timestamp()) * 1000)::bigint,
  unique (file_name, lang, source)
);

create index if not exists idx_video_subtitles_file
  on public.video_subtitles (file_name, status);

create index if not exists idx_video_subtitles_claim
  on public.video_subtitles (status, locked_at)
  where status in ('pending', 'running');

create index if not exists idx_video_subtitles_search
  on public.video_subtitles using gin (search_vec);

alter table public.video_subtitles enable row level security;
revoke all on table public.video_subtitles from public, anon, authenticated;
grant all on table public.video_subtitles to service_role;
grant usage, select on sequence public.video_subtitles_id_seq to service_role;
