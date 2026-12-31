-- 019-vault-album-publish.sql
-- Vault files stay private at rest; sharing one to an album marks
-- files.album_shared while an album link exists. Adds an atomic publish RPC so
-- album links and the shared flag cannot diverge when a request fails midway.

alter table if exists public.files
  add column if not exists album_shared boolean not null default false;

create index if not exists idx_files_album_shared on public.files (album_shared)
  where album_shared = true;

-- Older builds published vault files by flipping visibility to public. Move
-- that state to the album_shared model and drop dead links from trashed or
-- taken-down items.
update public.files f
   set visibility = 'private',
       album_shared = exists (
         select 1 from public.album_files af where af.file_name = f.name
       )
 where f.vault_item_id is not null
   and f.visibility = 'public';

delete from public.album_files af
 using public.files f, public.vault_items vi
 where af.file_name = f.name
   and f.vault_item_id = vi.id
   and (vi.deleted_at is not null or vi.status = 'takedown');

update public.files f
   set album_shared = false
 where f.vault_item_id is not null
   and not exists (select 1 from public.album_files af where af.file_name = f.name);

create or replace function public.publish_vault_files_to_album(
  p_owner_hash text,
  p_album_short text,
  p_item_id text,
  p_file_names text[],
  p_max_files int
) returns jsonb language plpgsql as $$
declare
  v_album public.albums;
  v_item public.vault_items;
  v_available text[];
  v_requested text[];
  v_selected text[];
  v_existing text[];
  v_added text[];
  v_already text[];
  v_unknown text[];
  v_count int;
  v_pos int;
  v_name text;
  v_now bigint;
begin
  select * into v_album
    from public.albums
   where short = p_album_short
   for update;
  if not found or v_album.owner_hash is null or v_album.owner_hash <> p_owner_hash then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Album not found.');
  end if;

  select * into v_item
    from public.vault_items
   where id = p_item_id and owner_hash = p_owner_hash
   for update;
  if not found or v_item.deleted_at is not null or v_item.status = 'takedown' then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Item not found.');
  end if;

  select coalesce(array_agg(f.name order by f.uploaded_at nulls last, f.name), '{}')
    into v_available
    from public.files f
   where f.vault_item_id = p_item_id
     and f.owner_hash = p_owner_hash
     and f.deleted_at is null;
  if coalesce(array_length(v_available, 1), 0) = 0 then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'No ready files to publish.');
  end if;

  if p_file_names is null then
    v_selected := v_available;
  else
    if coalesce(array_length(p_file_names, 1), 0) = 0 then
      return jsonb_build_object('ok', false, 'code', 'invalid_selection', 'message', 'Select at least one file to publish.');
    end if;
    select coalesce(array_agg(distinct x), '{}')
      into v_unknown
      from unnest(p_file_names) as t(x)
     where x is null or btrim(x) = '' or not (btrim(x) = any(v_available));
    if coalesce(array_length(v_unknown, 1), 0) > 0 then
      return jsonb_build_object('ok', false, 'code', 'invalid_selection', 'message', 'Some selected files are not part of this item.');
    end if;
    select array_agg(x order by first_ord)
      into v_selected
      from (
        select btrim(t.x) as x, min(t.ord) as first_ord
          from unnest(p_file_names) with ordinality as t(x, ord)
         group by btrim(t.x)
      ) dedup;
  end if;

  select coalesce(array_agg(file_name), '{}')
    into v_already
    from public.album_files
   where album_short = p_album_short
     and file_name = any(v_selected);
  select coalesce(array_agg(x), '{}')
    into v_added
    from unnest(v_selected) as t(x)
   where not (x = any(v_already));

  select count(*) into v_count
    from public.album_files
   where album_short = p_album_short;
  if p_max_files is not null and p_max_files > 0 and v_count + coalesce(array_length(v_added, 1), 0) > p_max_files then
    return jsonb_build_object(
      'ok', false,
      'code', 'album_full',
      'message', case
        when p_max_files - v_count <= 0 then
          'This album is full (' || p_max_files || ' files max). Remove a file or choose another album.'
        else
          'This album only has room for ' || (p_max_files - v_count) || ' more file(s) (' || p_max_files || ' max). Select fewer files.'
      end
    );
  end if;

  select coalesce(max(position), -1) into v_pos
    from public.album_files
   where album_short = p_album_short;
  foreach v_name in array v_added loop
    v_pos := v_pos + 1;
    insert into public.album_files (album_short, file_name, position)
    values (p_album_short, v_name, v_pos)
    on conflict (album_short, file_name) do nothing;
  end loop;

  update public.files
     set album_shared = true
   where name = any(v_selected)
     and owner_hash = p_owner_hash
     and vault_item_id is not null;

  v_now := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  update public.vault_items
     set updated_at = v_now
   where id = p_item_id and owner_hash = p_owner_hash;

  return jsonb_build_object(
    'ok', true,
    'published', to_jsonb(v_selected),
    'added', to_jsonb(v_added),
    'alreadyInAlbum', to_jsonb(v_already),
    'album', jsonb_build_object(
      'short', v_album.short,
      'title', v_album.title,
      'description', v_album.description
    ),
    'albumFileCount', v_count + coalesce(array_length(v_added, 1), 0)
  );
end $$;

notify pgrst, 'reload schema';
