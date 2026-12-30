-- Fix multi-file Vault transfer finalization:
-- Previously, finalize_vault_transfer updated ALL rows in vault_transfer_files
-- for a transfer_id to the same file_name, triggering unique constraint
-- violation (23505) on multi-file torrents/packs.

create or replace function public.finalize_vault_transfer(
  p_transfer_id text, p_file_name text, p_original_name text, p_mime text,
  p_size bigint, p_object_key text, p_account_id text, p_sha256 text default null
) returns public.vault_transfers language plpgsql as $$
declare
  t public.vault_transfers;
  v_now bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
  select * into t from public.vault_transfers where id = p_transfer_id for update;
  if not found then return null; end if;
  if t.state = 'done' then return t; end if;
  if t.cancel_requested then
    update public.vault_transfers set state = 'cancelled', finished_at = v_now, updated_at = v_now
     where id = p_transfer_id;
    select * into t from public.vault_transfers where id = p_transfer_id;
    return t;
  end if;
  insert into public.files
    (name, owner_hash, original_name, mime, size, sha256, uploaded_at, status,
     storage, account_id, object_key, visibility, vault_item_id)
  values
    (p_file_name, t.owner_hash, p_original_name, coalesce(p_mime, 'application/octet-stream'),
     coalesce(p_size, t.bytes_fetched), p_sha256, v_now, 'ready', 'hf', p_account_id,
     p_object_key, 'private', t.item_id)
  on conflict (name) do nothing;
  update public.vault_transfer_files
     set state = 'stored', file_name = p_file_name, object_key = p_object_key,
         size = coalesce(p_size, t.bytes_fetched), mime = coalesce(p_mime, mime)
   where transfer_id = p_transfer_id
     and (
       file_name = p_file_name
       or (file_name is null and (select count(*) from public.vault_transfer_files where transfer_id = p_transfer_id) = 1)
     );
  update public.vault_transfers
     set state = 'done', finished_at = v_now, updated_at = v_now,
         lease_until = 0, error_code = null, error_message = null
   where id = p_transfer_id;
  update public.vault_items set status = 'ready',
         total_bytes = coalesce(p_size, t.bytes_fetched), updated_at = v_now
   where id = t.item_id;
  if t.period_key is not null then
    insert into public.vault_usage (owner_hash, period_key)
    values (t.owner_hash, t.period_key) on conflict do nothing;
    update public.vault_usage
       set fetched_bytes = fetched_bytes + t.bytes_fetched,
           reserved_bytes = greatest(0, reserved_bytes - t.reserved_bytes)
     where owner_hash = t.owner_hash and period_key = t.period_key;
  end if;
  select * into t from public.vault_transfers where id = p_transfer_id;
  return t;
end $$;
