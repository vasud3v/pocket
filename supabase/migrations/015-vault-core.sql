-- Vault core: owner-scoped cloud library with metered fetch, reservation and
-- private-by-default media. Additive; safe to re-run.

alter table if exists public.files
  add column if not exists visibility text not null default 'public',
  add column if not exists vault_item_id text,
  add column if not exists deleted_at bigint,
  add column if not exists original_deleted_at bigint;

create index if not exists idx_files_vault_item on public.files (vault_item_id)
  where vault_item_id is not null;

create table if not exists public.vault_plans (
  code                text primary key,
  display_name        text not null,
  monthly_fetch_bytes bigint not null,
  soft_fetch_bytes    bigint not null,
  storage_bytes       bigint not null,
  max_file_bytes      bigint not null,
  max_active_transfers integer not null default 1,
  delivery_bps        integer not null default 0,
  price_cents         integer not null default 0,
  created_at          bigint not null
);

insert into public.vault_plans
  (code, display_name, monthly_fetch_bytes, soft_fetch_bytes, storage_bytes, max_file_bytes,
   max_active_transfers, delivery_bps, price_cents, created_at)
values
  ('free', 'Free', 2147483648, 1073741824, 2147483648, 2147483648, 1, 0, 0, 1766900000000),
  ('plus', 'Plus', 107374182400, 107374182400, 107374182400, 21474836480, 2, 0, 499, 1766900000000),
  ('unlimited', 'Unlimited', 1073741824000, 1073741824000, 1073741824000, 53687091200, 3, 0, 0, 1766900000000)
on conflict (code) do nothing;

create table if not exists public.vault_memberships (
  owner_hash   text primary key,
  plan_code    text not null references public.vault_plans(code),
  status       text not null default 'active',
  period_start bigint not null,
  period_end   bigint not null,
  source       text not null default 'admin',
  granted_by   text,
  updated_at   bigint not null
);

create table if not exists public.vault_items (
  id              text primary key,
  owner_hash      text not null,
  title           text not null,
  source_kind     text not null default 'url',
  source_url      text,
  status          text not null default 'queued',
  total_bytes     bigint not null default 0,
  created_at      bigint not null,
  updated_at      bigint not null,
  deleted_at      bigint,
  takedown_at     bigint,
  takedown_reason text
);
create index if not exists idx_vault_items_owner on public.vault_items (owner_hash, created_at desc);
create unique index if not exists uq_vault_item_live_source
  on public.vault_items (owner_hash, source_kind, source_url)
  where deleted_at is null and status in ('queued', 'fetching');

create table if not exists public.vault_transfers (
  id               text primary key,
  owner_hash       text not null,
  item_id          text not null references public.vault_items(id),
  kind             text not null default 'url',
  source_url       text,
  requested_name   text,
  max_bytes        bigint not null,
  reserved_bytes   bigint not null,
  state            text not null default 'queued',
  attempts         integer not null default 0,
  next_attempt_at  bigint not null default 0,
  lease_owner      text,
  lease_until      bigint not null default 0,
  bytes_fetched    bigint not null default 0,
  error_code       text,
  error_message    text,
  cancel_requested boolean not null default false,
  idempotency_key  text,
  period_key       text,
  created_at       bigint not null,
  started_at       bigint,
  finished_at      bigint,
  updated_at       bigint not null
);
create index if not exists idx_vault_transfers_claim
  on public.vault_transfers (state, next_attempt_at, lease_until);
create index if not exists idx_vault_transfers_owner on public.vault_transfers (owner_hash, created_at desc);
create unique index if not exists uq_vault_transfer_idem
  on public.vault_transfers (owner_hash, idempotency_key) where idempotency_key is not null;

create table if not exists public.vault_transfer_files (
  id            text primary key,
  transfer_id   text not null references public.vault_transfers(id),
  item_id       text not null references public.vault_items(id),
  file_name     text unique,
  original_name text not null,
  mime          text,
  size          bigint not null default 0,
  object_key    text,
  state         text not null default 'pending',
  created_at    bigint not null
);
create index if not exists idx_vault_tf_transfer on public.vault_transfer_files (transfer_id);

create table if not exists public.vault_usage (
  owner_hash     text not null,
  period_key     text not null,
  fetched_bytes  bigint not null default 0,
  reserved_bytes bigint not null default 0,
  primary key (owner_hash, period_key)
);

create table if not exists public.vault_events (
  id          bigserial primary key,
  owner_hash  text not null,
  item_id     text,
  transfer_id text,
  type        text not null,
  data        jsonb not null default '{}'::jsonb,
  created_at  bigint not null
);
create index if not exists idx_vault_events_item on public.vault_events (item_id, id);

-- Atomically reserve bytes before a transfer may download. Returns false when
-- fetched + reserved + requested would pass the plan ceiling.
create or replace function public.reserve_vault_bytes(
  p_owner_hash text, p_period_key text, p_amount bigint, p_limit_bytes bigint
) returns boolean language plpgsql as $$
declare ok boolean;
begin
  insert into public.vault_usage (owner_hash, period_key)
  values (p_owner_hash, p_period_key)
  on conflict do nothing;
  update public.vault_usage
     set reserved_bytes = reserved_bytes + greatest(p_amount, 0)
   where owner_hash = p_owner_hash
     and period_key = p_period_key
     and fetched_bytes + reserved_bytes + greatest(p_amount, 0) <= p_limit_bytes;
  ok := found;
  if ok is null then ok := false; end if;
  return ok;
end $$;

-- Claim the oldest eligible transfer. SKIP LOCKED keeps concurrent workers on
-- different rows; the queued+lease guard makes a double claim harmless.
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

create or replace function public.heartbeat_vault_transfer(
  p_transfer_id text, p_worker text, p_lease_ms bigint,
  p_bytes_fetched bigint default null, p_state text default null
) returns boolean language plpgsql as $$
declare
  v_now bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_rows integer;
begin
  update public.vault_transfers
     set lease_until = v_now + p_lease_ms,
         bytes_fetched = coalesce(greatest(p_bytes_fetched, 0), bytes_fetched),
         state = coalesce(p_state, state),
         updated_at = v_now
   where id = p_transfer_id and lease_owner = p_worker;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;

-- Commit a completed transfer: insert the private file, mark transfer/item
-- done and settle usage. Idempotent on transfer state = 'done'.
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
   where transfer_id = p_transfer_id;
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

create or replace function public.fail_vault_transfer(
  p_transfer_id text, p_code text, p_message text,
  p_retry boolean default false, p_backoff_ms bigint default 0
) returns public.vault_transfers language plpgsql as $$
declare
  t public.vault_transfers;
  v_now bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
  select * into t from public.vault_transfers where id = p_transfer_id for update;
  if not found then return null; end if;
  if p_retry then
    update public.vault_transfers
       set state = 'queued', lease_owner = null, lease_until = 0,
           next_attempt_at = v_now + greatest(coalesce(p_backoff_ms, 0), 0),
           error_code = p_code, error_message = left(p_message, 500), updated_at = v_now
     where id = p_transfer_id;
    update public.vault_items set status = 'queued', updated_at = v_now
     where id = t.item_id;
  else
    update public.vault_transfers
       set state = 'failed', lease_owner = null, lease_until = 0, finished_at = v_now,
           error_code = p_code, error_message = left(p_message, 500), updated_at = v_now
     where id = p_transfer_id;
    update public.vault_items set status = 'failed', updated_at = v_now
     where id = t.item_id;
    if t.period_key is not null then
      insert into public.vault_usage (owner_hash, period_key)
      values (t.owner_hash, t.period_key) on conflict do nothing;
      update public.vault_usage
         set fetched_bytes = fetched_bytes + t.bytes_fetched,
             reserved_bytes = greatest(0, reserved_bytes - t.reserved_bytes)
       where owner_hash = t.owner_hash and period_key = t.period_key;
    end if;
  end if;
  select * into t from public.vault_transfers where id = p_transfer_id;
  return t;
end $$;

alter table vault_plans enable row level security;
alter table vault_memberships enable row level security;
alter table vault_items enable row level security;
alter table vault_transfers enable row level security;
alter table vault_transfer_files enable row level security;
alter table vault_usage enable row level security;
alter table vault_events enable row level security;
