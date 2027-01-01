-- 022-video-views.sql
-- Adds video view counting with an atomic increment RPC.

alter table public.files
  add column if not exists view_count bigint not null default 0,
  add column if not exists last_viewed_at bigint;

create index if not exists idx_files_view_count
  on public.files (view_count desc)
  where deleted_at is null;

create or replace function public.increment_file_view(p_name text)
returns bigint language plpgsql as $$
declare
  v_now bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_count bigint;
begin
  update public.files
     set view_count = coalesce(view_count, 0) + 1,
         last_viewed_at = v_now
   where name = p_name
     and deleted_at is null
   returning view_count into v_count;
  return coalesce(v_count, 0);
end $$;

revoke execute on function public.increment_file_view(text) from public, anon, authenticated;
grant execute on function public.increment_file_view(text) to service_role;
