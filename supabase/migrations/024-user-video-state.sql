-- 024-user-video-state.sql
-- Cross-device sync for Likes, Watch Later, and Continue Watching positions.

create table if not exists public.user_video_state (
  owner_hash   text not null,
  file_name    text not null references public.files(name) on delete cascade,
  liked        boolean not null default false,
  watch_later  boolean not null default false,
  position_sec integer not null default 0,
  duration_sec integer not null default 0,
  updated_at   bigint not null default (extract(epoch from clock_timestamp()) * 1000)::bigint,
  primary key (owner_hash, file_name)
);

create index if not exists idx_user_video_state_owner
  on public.user_video_state (owner_hash, updated_at desc);

alter table public.user_video_state enable row level security;
revoke all on table public.user_video_state from public, anon, authenticated;
grant all on table public.user_video_state to service_role;
