-- 020-library-performance.sql
-- Fast aggregate queries for paged library views and album cards. Without
-- these, a large account forces one PostgREST query per album and a full table
-- scan of every file row just to render totals.

create index if not exists idx_files_owner_uploaded
  on public.files (owner_hash, uploaded_at desc, name);

create or replace function public.library_stats(p_owner_hash text)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'file_count', count(*),
    'total_bytes', coalesce(sum(size), 0)
  )
  from public.files
  where owner_hash = p_owner_hash
    and vault_item_id is null
    and deleted_at is null
    and (expires_at is null or expires_at > (extract(epoch from clock_timestamp()) * 1000)::bigint);
$$;

create or replace function public.album_file_counts(p_owner_hash text)
returns table(short text, file_count bigint) language sql stable as $$
  select a.short, count(af.file_name)::bigint as file_count
  from public.albums a
  left join public.album_files af on af.album_short = a.short
  where a.owner_hash = p_owner_hash
  group by a.short;
$$;

notify pgrst, 'reload schema';
