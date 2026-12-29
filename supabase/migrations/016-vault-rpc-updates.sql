-- 016-vault-rpc-updates.sql
-- Re-applies the corrected claim_vault_transfer so workers can reclaim rows
-- stuck in fetching/uploading/finalizing whose lease has expired. Migration
-- 015 was applied before the reclaim fix, so production needs this update.

create or replace function public.claim_vault_transfer(
  p_worker text, p_lease_ms bigint
) returns setof public.vault_transfers language plpgsql as $$
declare
  v_id text;
  v_now bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
  select id into v_id
    from public.vault_transfers
   where state in ('queued', 'fetching', 'uploading', 'finalizing')
     and next_attempt_at <= v_now
     and lease_until < v_now
     and cancel_requested = false
   order by created_at asc
   limit 1
   for update skip locked;
  if v_id is null then return; end if;
  update public.vault_transfers
     set state = 'fetching',
         lease_owner = p_worker,
         lease_until = v_now + p_lease_ms,
         attempts = attempts + 1,
         started_at = coalesce(started_at, v_now),
         updated_at = v_now
   where id = v_id and lease_until < v_now;
  if not found then return; end if;
  return query select * from public.vault_transfers where id = v_id;
end $$;

notify pgrst, 'reload schema';
