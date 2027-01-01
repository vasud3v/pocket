-- 023-view-coviews.sql
-- Adds watch-time aggregates on files + lightweight item-to-item co-view table
-- ("viewers who watched A also watched B") for collaborative filtering.

alter table public.files
  add column if not exists watch_seconds_total bigint not null default 0;

create table if not exists public.video_co_views (
  src_name   text not null references public.files(name) on delete cascade,
  dst_name   text not null references public.files(name) on delete cascade,
  score      real not null default 1,
  updated_at bigint not null default (extract(epoch from clock_timestamp()) * 1000)::bigint,
  primary key (src_name, dst_name),
  check (src_name <> dst_name)
);

create index if not exists idx_video_co_views_src
  on public.video_co_views (src_name, score desc);

alter table public.video_co_views enable row level security;
revoke all on table public.video_co_views from public, anon, authenticated;
grant all on table public.video_co_views to service_role;

-- Atomic co-view upsert with 14-day half-life exponential decay.
create or replace function public.record_co_view(p_src text, p_dst text, p_weight real default 1.0)
returns void language plpgsql as $$
declare
  v_now bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_half_life_ms double precision := 14.0 * 24.0 * 3600.0 * 1000.0;
begin
  if p_src is null or p_dst is null or p_src = p_dst then return; end if;
  insert into public.video_co_views (src_name, dst_name, score, updated_at)
  values (p_src, p_dst, greatest(0.1, p_weight), v_now)
  on conflict (src_name, dst_name) do update
    set score = (public.video_co_views.score * power(0.5, greatest(0, v_now - public.video_co_views.updated_at) / v_half_life_ms))
                + greatest(0.1, p_weight),
        updated_at = v_now;
end $$;

revoke execute on function public.record_co_view(text, text, real) from public, anon, authenticated;
grant execute on function public.record_co_view(text, text, real) to service_role;
