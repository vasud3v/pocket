#!/usr/bin/env bash
# =============================================================================
# 📸 snapshot-state.sh — snapshot the FULL Supabase state into an archive
# =============================================================================
# Produces ./supabase-state.tar.zst containing:
#   db-backups/          - custom-format dumps of every connectable database
#   db-backups/globals.sql - roles, memberships, and tablespaces
#   .state-settings.env  - allowlisted non-secret runtime settings
#   postgresql.auto.conf - PostgreSQL ALTER SYSTEM settings
#   pgsodium_root.key    - Vault encryption key (from the db-config volume)
#   volumes/functions    - edge functions managed via Studio
#   volumes/snippets     - SQL snippets managed via Studio
#   dump.rdb             - Redis RDB (compact, secondary/fallback)
#   appendonlydir/       - Redis AOF (primary: written on every change)
#
# Called by the keepalive loop every 5 minutes AND by the final shutdown step.
# Crash-safe: a previous archive is never removed until the new one is fully
# written (write .new, then atomic mv).
# =============================================================================
set -uo pipefail

COMPOSE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$COMPOSE_DIR"

# ── 1. Dump every connectable database and cluster globals ─────────────
if ! docker compose exec -T db pg_isready -U postgres > /dev/null 2>&1; then
  echo "  ERROR: PostgreSQL is not ready; keeping the previous complete archive" >&2
  exit 1
fi

DB_STAGING="$(mktemp -d ./db-backups.new.XXXXXX)"
# World-writable: pg_dump runs as the container's postgres user and writes
# into this dir through the /mnt/host bind mount.
chmod 777 "$DB_STAGING"
if ! DB_LIST=$(docker compose exec -T db psql -U postgres -d postgres -At -F '|' -c \
  "SELECT replace(encode(convert_to(datname, 'UTF8'), 'base64'), chr(10), '') || '|' || replace(encode(convert_to(pg_get_userbyid(datdba), 'UTF8'), 'base64'), chr(10), '') FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname"); then
  echo "  ERROR: could not enumerate PostgreSQL databases; keeping the previous archive" >&2
  rm -rf "$DB_STAGING"
  exit 1
fi
if [ -z "$DB_LIST" ]; then
  echo "  ERROR: PostgreSQL returned no connectable databases; keeping the previous archive" >&2
  rm -rf "$DB_STAGING"
  exit 1
fi

if ! docker compose exec -T db pg_dumpall -U postgres --globals-only > "$DB_STAGING/globals.sql"; then
  echo "  ERROR: failed to dump PostgreSQL roles and global settings" >&2
  rm -rf "$DB_STAGING"
  exit 1
fi

: > "$DB_STAGING/manifest.tsv"
DB_INDEX=0
mapfile -t DB_ENTRIES <<< "$DB_LIST"
for DB_ENTRY in "${DB_ENTRIES[@]}"; do
  [ -n "$DB_ENTRY" ] || continue
  IFS='|' read -r DB_NAME_B64 DB_OWNER_B64 <<< "$DB_ENTRY"
  [ -n "$DB_NAME_B64" ] || continue
  DB_INDEX=$((DB_INDEX + 1))
  DB_NAME="$(printf '%s' "$DB_NAME_B64" | base64 -d)"
  DB_OWNER="$(printf '%s' "$DB_OWNER_B64" | base64 -d)"
  if [ -z "$DB_NAME" ] || [ -z "$DB_OWNER" ]; then
    echo "  ERROR: invalid database metadata returned by PostgreSQL" >&2
    rm -rf "$DB_STAGING"
    exit 1
  fi
  DB_DUMP_NAME="$(printf 'db-%08d.d' "$DB_INDEX")"
  echo "  🗄️  dumping database: $DB_NAME"
  # Purge analytics log tables first: they are ephemeral Kong access-log
  # noise (millions of rows — the bulk of the archive), they grow every
  # minute, and a single malformed JSON row aborts the whole pg_restore COPY
  # on the next session. Truncating keeps dumps tiny and restores reliable.
  docker compose exec -T db psql -U supabase_admin -d "$DB_NAME" -q \
    -c "DO \$\$ DECLARE t text; BEGIN FOR t IN SELECT schemaname||'.'||tablename FROM pg_tables WHERE tablename LIKE 'log_events%' LOOP EXECUTE 'TRUNCATE '||t; END LOOP; END \$\$;" \
    </dev/null >/dev/null 2>&1 || true
  touch ./.log-purge-active
  # Dump straight onto runner disk through the /mnt/host bind mount — no
  # docker cp back (that copy cost ~55s per snapshot on a 600MB dump). The
  # staging dir lives under the workspace, so the container sees it at
  # /mnt/host/<basename>; atomic publish via mv below is unchanged.
  STAGING_IN_CONTAINER="/mnt/host/$(basename "$DB_STAGING")"
  # Directory format + --jobs=4: the only pg_dump format that can dump in
  # parallel (custom format is single-threaded). --compress=0: the outer zstd
  # tar compresses once — double compression was ~3x slower for no real gain.
  if ! docker compose exec -T db pg_dump -U postgres --format=directory --jobs=4 --compress=0 --create \
       --dbname="$DB_NAME" -f "$STAGING_IN_CONTAINER/$DB_DUMP_NAME" </dev/null \
       || ! docker compose exec -T db pg_restore --list "$STAGING_IN_CONTAINER/$DB_DUMP_NAME" </dev/null >/dev/null \
       || [ ! -d "$DB_STAGING/$DB_DUMP_NAME" ]; then
    echo "  ERROR: failed to dump database: $DB_NAME" >&2
    rm -rf "$DB_STAGING"
    exit 1
  fi
  # pg_dump (container's postgres user) creates the dump dir with 0700 —
  # unreadable by the runner-side tar that packs the archive AND by the
  # container-side pg_restore after the next session extracts it. Relax it.
  # a+rwX (not a+rX): the runner must also be able to DELETE these dirs when
  # rotating db-backups.previous — a+rX left them undeletable, so every
  # snapshot nested the old dumps inside db-backups.previous and the archive
  # grew ~20MB per tick until the HF vault hit its storage quota.
  docker compose exec -T db chmod -R a+rwX "$STAGING_IN_CONTAINER/$DB_DUMP_NAME" </dev/null >/dev/null 2>&1 || true
  printf '%s\t%s\t%s\n' "$DB_DUMP_NAME" "$DB_NAME_B64" "$DB_OWNER_B64" >> "$DB_STAGING/manifest.tsv"
done

if [ "$DB_INDEX" -eq 0 ]; then
  echo "  ERROR: no database dumps were created; keeping the previous archive" >&2
  rm -rf "$DB_STAGING"
  exit 1
fi

DB_OLD="./db-backups.previous"
# sudo: the dump dirs are owned by the container user; if the chmod above ever
# misses, a plain rm would fail and the rotation would nest old dumps inside
# db-backups.previous forever (archive growth + HF quota exhaustion).
sudo rm -rf "$DB_OLD" 2>/dev/null || rm -rf "$DB_OLD" 2>/dev/null || true
if [ -d ./db-backups ]; then
  mv ./db-backups "$DB_OLD"
fi
if mv "$DB_STAGING" ./db-backups; then
  DB_STAGING=""
  sudo rm -rf "$DB_OLD" 2>/dev/null || rm -rf "$DB_OLD" 2>/dev/null || true
  echo "  ✅ complete database snapshot updated ($DB_INDEX databases)"
else
  [ ! -d "$DB_OLD" ] || mv "$DB_OLD" ./db-backups
  echo "  ERROR: could not publish the complete database snapshot" >&2
  rm -rf "$DB_STAGING"
  exit 1
fi

if ! bash utils/state-settings.sh save; then
  echo "  ERROR: could not snapshot runtime settings" >&2
  exit 1
fi

# ── 2. Save PostgreSQL ALTER SYSTEM settings ───────────────────────────
PG_AUTO_CONF_NEW=./postgresql.auto.conf.new
if docker compose exec -T db sh -c 'test -f "$PGDATA/postgresql.auto.conf"'; then
  if ! docker compose exec -T db sh -c 'cat "$PGDATA/postgresql.auto.conf"' > "$PG_AUTO_CONF_NEW"; then
    echo "  ERROR: could not snapshot PostgreSQL ALTER SYSTEM settings" >&2
    rm -f "$PG_AUTO_CONF_NEW"
    exit 1
  fi
  if [ -s "$PG_AUTO_CONF_NEW" ]; then
    mv -f "$PG_AUTO_CONF_NEW" ./postgresql.auto.conf
  else
    rm -f "$PG_AUTO_CONF_NEW" ./postgresql.auto.conf
  fi
else
  rm -f "$PG_AUTO_CONF_NEW" ./postgresql.auto.conf
fi

# ── 3. Save the pgsodium root key (straight from the db-config volume) ──
DB_VOL=db-config
if docker volume inspect "$DB_VOL" >/dev/null 2>&1 && \
   docker run --rm -v "$DB_VOL":/etc/postgresql-custom supabase/postgres:17.6.1.136 \
     sh -c "cat /etc/postgresql-custom/pgsodium_root.key" > ./pgsodium_root.key 2>/dev/null && \
   [ -s ./pgsodium_root.key ]; then
  chmod 600 ./pgsodium_root.key 2>/dev/null || true
  echo "  🔑 pgsodium root key saved"
else
  rm -f ./pgsodium_root.key
  echo "  ℹ️  no pgsodium key found in db-config volume"
fi

# ── 4. Save Redis data; fail rather than archive an incomplete state ─────
# Redis persists in two formats and BOTH are archived:
#   appendonlydir/  AOF — primary. Appended on every write, so it captures
#                   everything up to the last second (durable across in-session
#                   container restarts and hard kills).
#   dump.rdb        RDB — compact secondary and fallback if the AOF is ever
#                   missing/unreadable on restore.
if RUNNING_SERVICES="$(docker compose ps --services --filter "status=running" 2>/dev/null)" \
   && printf '%s\n' "$RUNNING_SERVICES" | grep -qx "redis"; then
  echo "  💾 saving Redis data..."
  redis_cli() {
    # Resolve the password from the RUNNING container, not the host-side .env.
    # compose injects REDIS_PASSWORD into the redis service and passes the same
    # value to `--requirepass`, so this can never disagree with the server. The
    # host copy did drift (quote/escaping), and every snapshot tick then failed
    # with NOAUTH while Redis itself was healthy.
    docker compose exec -T redis sh -c '
      if [ -n "${REDIS_PASSWORD:-}" ]; then
        exec redis-cli --no-auth-warning -a "$REDIS_PASSWORD" "$@"
      fi
      exec redis-cli "$@"
    ' sh "$@"
  }
  validate_aof_dir() {
    local dir="$1" line file kind count=0
    [ -s "$dir/appendonly.aof.manifest" ] || return 1
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%$'\r'}"
      [ -n "$line" ] || continue
      set -- $line
      [ "$#" -eq 6 ] && [ "$1" = "file" ] && [ "$3" = "seq" ] \
        && [[ "$4" =~ ^[0-9]+$ ]] && [ "$5" = "type" ] \
        && { [ "$6" = "b" ] || [ "$6" = "i" ]; } || return 1
      file="$2"
      kind="$6"
      [[ "$file" =~ ^appendonly\.aof\.[0-9]+\.(base\.rdb|incr\.aof)$ ]] \
        || return 1
      [ -f "$dir/$file" ] || return 1
      if [ "$kind" = "b" ]; then
        [[ "$file" == *.base.rdb ]] && [ -s "$dir/$file" ] || return 1
      else
        [[ "$file" == *.incr.aof ]] || return 1
      fi
      count=$((count + 1))
    done < "$dir/appendonly.aof.manifest"
    [ "$count" -gt 0 ]
  }
  if [ "$(redis_cli ping)" != "PONG" ]; then
    # The old path hid the real error behind 2>/dev/null, so a failing Redis
    # stayed undiagnosed for days (every tick just said "authentication or
    # health check failed"). Capture what actually happened, then give the
    # container one restart-and-retry before giving up: Redis here is a cache,
    # so a restart is safe and recovers a wedged/half-loaded instance.
    echo "  WARN: redis ping failed; capturing diagnostics" >&2
    docker compose ps redis 2>&1 | sed 's/^/    /' >&2 || true
    echo "    raw ping: $(docker compose exec -T redis sh -c 'if [ -n "${REDIS_PASSWORD:-}" ]; then exec redis-cli --no-auth-warning -a "$REDIS_PASSWORD" ping; fi; exec redis-cli ping' 2>&1 | tr '\n' ' ' | head -c 300)" >&2
    docker compose logs redis --tail 25 2>&1 | sed 's/^/    /' >&2 || true
    docker compose restart redis >/dev/null 2>&1 || true
    sleep 8
    if [ "$(redis_cli ping)" = "PONG" ]; then
      echo "  redis recovered after restart; continuing with the snapshot" >&2
    else
      echo "    post-restart ping: $(docker compose exec -T redis sh -c 'if [ -n "${REDIS_PASSWORD:-}" ]; then exec redis-cli --no-auth-warning -a "$REDIS_PASSWORD" ping; fi; exec redis-cli ping' 2>&1 | tr '\n' ' ' | head -c 300)" >&2
      echo "  ERROR: Redis authentication or health check failed; keeping the previous complete archive" >&2
      exit 1
    fi
  fi

  # Poll until ALL named background-persistence flags report 0. Redis only
  # renames a completed dump/rewrite into place at the very end, so copying
  # while one is in flight (or merely scheduled) would capture a partial file —
  # and a broken RDB/AOF makes Redis refuse to boot on the next session.
  # `aof_rewrite_scheduled` matters too: a rewrite that is queued but not yet
  # started would otherwise kick off halfway through our copy.
  wait_persistence() {
    local tries="${1:-30}"; shift
    for _ in $(seq 1 "$tries"); do
      local info busy=0
      if ! info=$(redis_cli info persistence) || [ -z "$info" ]; then
        return 1
      fi
      for field in "$@"; do
        if printf '%s\n' "$info" | grep -Eq "^${field}:1\r?$"; then busy=1; fi
      done
      if [ "$busy" -eq 0 ]; then return 0; fi
      sleep 1
    done
    return 1
  }

  # BGSAVE/BGREWRITEAOF instead of SAVE: a plain SAVE BLOCKS the server for the
  # whole dump, stalling every client (and Kong's rate limiting) for seconds
  # every 5 minutes. The background variants let Redis keep serving.
  if ! redis_cli bgsave >/dev/null; then
    echo "  ERROR: Redis refused BGSAVE; keeping the previous complete archive" >&2
    exit 1
  fi
  if ! wait_persistence 60 rdb_bgsave_in_progress rdb_bgsave_scheduled; then
    echo "  ERROR: Redis BGSAVE did not complete; keeping the previous complete archive" >&2
    exit 1
  fi
  RDB_STATUS="$(redis_cli info persistence | sed -n 's/^rdb_last_bgsave_status:\([a-z]*\).*/\1/p' | tr -d '\r')"
  if [ "$RDB_STATUS" != "ok" ]; then
    echo "  ERROR: Redis reports its last BGSAVE failed; keeping the previous complete archive" >&2
    exit 1
  fi

  # Compact the AOF so the archived copy stays small. Also async.
  AOF_CONFIG="$(redis_cli config get appendonly)"
  if ! printf '%s\n' "$AOF_CONFIG" | grep -q '^appendonly$'; then
    echo "  ERROR: could not read Redis appendonly configuration" >&2
    exit 1
  fi
  AOF_ENABLED="$(printf '%s\n' "$AOF_CONFIG" | tail -1 | tr -d '\r')"
  if [ "$AOF_ENABLED" = "yes" ]; then
    if ! redis_cli bgrewriteaof >/dev/null; then
      echo "  ERROR: Redis refused BGREWRITEAOF; keeping the previous complete archive" >&2
      exit 1
    fi
    if ! wait_persistence 60 aof_rewrite_scheduled aof_rewrite_in_progress; then
      echo "  ERROR: Redis BGREWRITEAOF did not complete; keeping the previous complete archive" >&2
      exit 1
    fi
    AOF_STATUS="$(redis_cli info persistence | sed -n 's/^aof_last_bgrewrite_status:\([a-z]*\).*/\1/p' | tr -d '\r')"
    if [ "$AOF_STATUS" != "ok" ]; then
      echo "  ERROR: Redis reports its last BGREWRITEAOF failed; keeping the previous complete archive" >&2
      exit 1
    fi
  else
    rm -rf ./appendonlydir ./appendonlydir.new
  fi

  # Copy dump.rdb via docker cp (daemon level, avoids directory lock/race).
  # Validate the RDB magic header before publishing it — a half-written file
  # would be worse than a stale one, because Redis would fail to start.
  if docker compose cp redis:/data/dump.rdb ./dump.rdb.new 2>/dev/null && \
     chmod a+r ./dump.rdb.new 2>/dev/null && \
     [ -s ./dump.rdb.new ] && [ "$(head -c 5 ./dump.rdb.new 2>/dev/null)" = "REDIS" ]; then
    mv -f ./dump.rdb.new ./dump.rdb
    chmod 644 ./dump.rdb 2>/dev/null || true
    echo "  ✅ Redis RDB saved ($(du -h ./dump.rdb | cut -f1))"
  else
    rm -f ./dump.rdb.new
    echo "  ERROR: Redis RDB could not be copied or failed validation; keeping the previous complete archive" >&2
    exit 1
  fi

  # AOF (Redis 7 multi-part: appendonlydir/ + .manifest). Every file named by
  # the manifest must be present before the new copy replaces the old one.
  if [ "$AOF_ENABLED" = "yes" ]; then
    rm -rf ./appendonlydir.new
    mkdir -p ./appendonlydir.new
    if docker compose cp redis:/data/appendonlydir/. ./appendonlydir.new/ 2>/dev/null && \
       chmod -R a+rX ./appendonlydir.new 2>/dev/null && \
       validate_aof_dir ./appendonlydir.new; then
      rm -rf ./appendonlydir.previous
      [ ! -d ./appendonlydir ] || mv ./appendonlydir ./appendonlydir.previous
      if ! mv ./appendonlydir.new ./appendonlydir; then
        [ ! -d ./appendonlydir.previous ] || mv ./appendonlydir.previous ./appendonlydir
        echo "  ERROR: could not publish the Redis AOF snapshot" >&2
        exit 1
      fi
      rm -rf ./appendonlydir.previous
      chmod -R a+rX ./appendonlydir 2>/dev/null || true
      echo "  ✅ Redis AOF saved ($(du -sh ./appendonlydir | cut -f1))"
    else
      rm -rf ./appendonlydir.new
      echo "  ERROR: Redis AOF copy failed validation; keeping the previous complete archive" >&2
      exit 1
    fi
  fi
else
  echo "  ERROR: Redis is not running or Compose service status could not be determined; keeping the previous complete archive" >&2
  exit 1
fi

# ── 5. Pack the full-state archive ─────────────────────────────────────
pack_archive() {
  local archive_files=(volumes/functions volumes/snippets db-backups)
  local inbucket_stage="" tar_log
  local -a tar_args
  [ -f ./.state-settings.env ] && archive_files+=(.state-settings.env)
  [ -s ./postgresql.auto.conf ] && archive_files+=(postgresql.auto.conf)
  [ -s ./pgsodium_root.key ] && archive_files+=(pgsodium_root.key)
  [ -s ./dump.rdb ] && archive_files+=(dump.rdb)
  [ -d ./appendonlydir ] && archive_files+=(appendonlydir)
  [ -s ./.cf-creds ] && archive_files+=(.cf-creds)

  date +%s > ./state-ts
  archive_files+=(state-ts)

  if docker compose ps --services --filter "status=running" 2>/dev/null \
    | grep -qx "supabase-mail"; then
    inbucket_stage="$(mktemp -d ./inbucket-snapshot.XXXXXX)" || return 1
    if ! mkdir -p "$inbucket_stage/volumes/inbucket/data"; then
      rm -rf "$inbucket_stage"
      return 1
    fi
    if ! docker compose cp supabase-mail:/data/. "$inbucket_stage/volumes/inbucket/data/"; then
      echo "  ERROR: could not copy Inbucket mail from the running container" >&2
      rm -rf "$inbucket_stage"
      return 1
    fi
  elif [ -d ./volumes/inbucket/data ]; then
    archive_files+=(volumes/inbucket/data)
  fi

  # Only drop the partial .new target: the previous complete archive stays on
  # disk until the new one has been packed AND renamed over it atomically, so a
  # failed pack really does leave the previous archive intact (the error branch
  # below promises "previous archive preserved").
  rm -f ./supabase-state.tar.zst.new
  tar_log="$(mktemp)"
  # zstd -T0 -3: ~5x faster than gzip with a BETTER ratio; the end-of-run
  # Actions cache save already uses zstd, so this also removes a transcode.
  tar_args=(--warning=no-file-changed --use-compress-program='zstd -T0 -3' -cf ./supabase-state.tar.zst.new -C .)
  tar_args+=("${archive_files[@]}")
  if [ -n "$inbucket_stage" ]; then
    tar_args+=(-C "$inbucket_stage" volumes/inbucket/data)
  fi
  if tar "${tar_args[@]}" 2>"$tar_log" && \
     mv -f ./supabase-state.tar.zst.new ./supabase-state.tar.zst; then
    SIZE=$(du -h ./supabase-state.tar.zst | cut -f1)
    echo "  ✅ full-state archive updated ($SIZE)"
    rm -f "$tar_log"
    [ -z "$inbucket_stage" ] || rm -rf "$inbucket_stage"
    return 0
  else
    rm -f ./supabase-state.tar.zst.new
    echo "  ⚠️  archive creation failed — previous archive preserved"
    [ -s "$tar_log" ] && sed 's/^/      /' "$tar_log"
    rm -f "$tar_log"
    [ -z "$inbucket_stage" ] || rm -rf "$inbucket_stage"
    return 1
  fi
}

pack_archive || exit 1

# ── 6. Off-site mirror to Cloudflare KV (realtime / fast-sync) ────────
# Cloudflare Workers KV allows 1,000 writes a day on the free plan, and every
# push costs 3 puts (chunk + generation manifest + latest pointer) plus ~2 deletes
# when the oldest generation is pruned. At 600s that still reached ~1,000 a day
# across restarts; 1800s keeps ~240/day with room for retries and re-runs.
PUSH_INTERVAL="${CF_PUSH_INTERVAL:-1800}"
CF_MARKER=./.cf_push_last
CF_SHA_MARKER=./.cf_push_sha
CF_QUOTA_FILE=./.cf_quota_exhausted

if [ -s ./supabase-state.tar.zst ]; then
  DO_PUSH=1
  CURRENT_SHA=$(sha256sum ./supabase-state.tar.zst 2>/dev/null | cut -d' ' -f1)
  LAST_SHA=$(cat "$CF_SHA_MARKER" 2>/dev/null || echo "")

  # Check if Cloudflare daily 1,000 writes quota was exhausted today
  if [ -f "$CF_QUOTA_FILE" ]; then
    RESET_TS=$(cat "$CF_QUOTA_FILE" 2>/dev/null || echo 0)
    NOW=$(date +%s)
    if [[ "$RESET_TS" =~ ^[0-9]+$ ]] && [ "$NOW" -lt "$RESET_TS" ]; then
      DO_PUSH=0
      echo "  ℹ️  Cloudflare push skipped: daily write limit (1,000 writes/day) reached for today. Paused until 00:00 UTC. Previous latest backup is safe."
    else
      rm -f "$CF_QUOTA_FILE"
    fi
  fi

  if [ "$DO_PUSH" = 1 ] && [ "${FORCE_PUSH:-0}" != "1" ]; then
    if [ -n "$CURRENT_SHA" ] && [ "$CURRENT_SHA" = "$LAST_SHA" ]; then
      DO_PUSH=0
      echo "  ℹ️  Cloudflare push skipped (state archive unchanged since last push)"
    elif [ -f "$CF_MARKER" ]; then
      LAST_PUSH=$(cat "$CF_MARKER" 2>/dev/null || echo 0)
      NOW=$(date +%s)
      if [[ "$LAST_PUSH" =~ ^[0-9]+$ ]] \
         && [ "$LAST_PUSH" -le "$NOW" ] \
         && [ $(( NOW - LAST_PUSH )) -lt $PUSH_INTERVAL ]; then
        DO_PUSH=0
        echo "  ℹ️  Cloudflare push skipped (last push < ${PUSH_INTERVAL}s ago)"
      else
        rm -f "$CF_MARKER"
      fi
    fi
  fi
  if [ "$DO_PUSH" = 1 ]; then
    PUSH_VERIFIED=0
    CRED_SYNC_ATTEMPT=0
    while [ "$CRED_SYNC_ATTEMPT" -lt 3 ]; do
      CRED_SYNC_ATTEMPT=$(( CRED_SYNC_ATTEMPT + 1 ))
      PUSH_VERIFIED=0
      CF_CREDS_BEFORE=""
      [ -s ./.cf-creds ] && CF_CREDS_BEFORE=$(sha256sum ./.cf-creds 2>/dev/null | cut -d' ' -f1)
      echo "  ☁️  pushing to Cloudflare..."
      if grep -q '^CF_API_TOKEN=.' .env 2>/dev/null \
         && grep -q '^CF_ACCOUNT_ID=.' .env 2>/dev/null \
         && grep -q '^CF_KV_NAMESPACE_ID=.' .env 2>/dev/null \
         && bash utils/cloudflare-backup.sh push ./supabase-state.tar.zst \
         && bash utils/cloudflare-backup.sh verify; then
        PUSH_VERIFIED=1
      fi
      CF_CREDS_AFTER=""
      [ -s ./.cf-creds ] && CF_CREDS_AFTER=$(sha256sum ./.cf-creds 2>/dev/null | cut -d' ' -f1)
      if [ "$CF_CREDS_BEFORE" = "$CF_CREDS_AFTER" ]; then
        [ "$PUSH_VERIFIED" -eq 1 ] && break
        echo "  ⚠️  off-site backup did not verify; retaining the previous Cloudflare backup"
        [ "$CRED_SYNC_ATTEMPT" -eq 3 ] || sleep 2
        continue
      fi
      echo "  ☁️  backup credentials rotated — repacking current state"
      PUSH_VERIFIED=0
      pack_archive || exit 1
    done
    if [ "$PUSH_VERIFIED" -eq 1 ]; then
      date +%s > "$CF_MARKER.new"
      mv -f "$CF_MARKER.new" "$CF_MARKER"
      [ -n "$CURRENT_SHA" ] && echo "$CURRENT_SHA" > "$CF_SHA_MARKER"
    elif grep -q '^CF_API_TOKEN=.' .env 2>/dev/null \
         && grep -q '^CF_ACCOUNT_ID=.' .env 2>/dev/null \
         && grep -q '^CF_KV_NAMESPACE_ID=.' .env 2>/dev/null; then
      echo "  ⚠️  Cloudflare backup failed verification; the next snapshot will retry"
    fi
  fi
fi

# ── 7. Off-site mirror to GitHub Release (rolling live-backup) ─────────
GH_AUTH_TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
if [ -s ./supabase-state.tar.zst ] && [ -n "$GH_AUTH_TOKEN" ]; then
  # Throttled: the 30s snapshot cadence would otherwise re-upload a ~20 MB asset
  # 2,880 times a day. The actions cache and Cloudflare mirror cover the window.
  GH_REL_INTERVAL="${GH_RELEASE_INTERVAL:-300}"
  GH_REL_MARKER=./.gh_release_last
  GH_REL_LAST=$(cat "$GH_REL_MARKER" 2>/dev/null || echo 0)
  if [[ "$GH_REL_LAST" =~ ^[0-9]+$ ]] && [ $(( $(date +%s) - GH_REL_LAST )) -lt "$GH_REL_INTERVAL" ] && [ -s ./supabase-state.tar.zst ]; then
    echo "  ℹ️  GitHub Release backup skipped (uploaded < ${GH_REL_INTERVAL}s ago)"
    GH_PUSH_OK=1
  else
  echo "  📦 pushing rolling backup to GitHub Release (live-backup)..."
  GH_PUSH_OK=0
  for gh_attempt in 1 2 3; do
    if GH_TOKEN="$GH_AUTH_TOKEN" gh release upload live-backup ./supabase-state.tar.zst --clobber >/dev/null 2>&1; then
      GH_PUSH_OK=1
      break
    else
      GH_TOKEN="$GH_AUTH_TOKEN" gh release create live-backup ./supabase-state.tar.zst --title "Live Database Backup" --notes "Automated rolling backup for Supabase self-hosted" >/dev/null 2>&1 && { GH_PUSH_OK=1; break; }
      sleep 2
    fi
  done
  if [ "$GH_PUSH_OK" -eq 1 ]; then
    echo "  ✅ rolling backup uploaded to GitHub Release"
    date +%s > "$GH_REL_MARKER.new" 2>/dev/null && mv -f "$GH_REL_MARKER.new" "$GH_REL_MARKER" 2>/dev/null || true
  else
    echo "  ℹ️  GitHub Release upload skipped or pending permissions"
  fi
  fi
fi

# ── 8. Real-time mid-job save to GitHub Actions Cache ──────────────────
# Throttled to every 3rd snapshot (~90s): each save uploads the archive to
# the cache service, and only the newest entry is ever restored. The save
# uses the EXACT BACKUP_FILE path string so the version hash matches
# actions/cache/restore@v6 — see save-actions-cache.cjs.
if [ -s ./supabase-state.tar.zst ] && [ -n "${ACTIONS_RUNTIME_TOKEN:-}" ] \
   && [ "$(( ${SLOT:-0} % 3 ))" -eq 0 ]; then
  echo "  💾 pushing real-time snapshot to GitHub Actions Cache..."
  node utils/save-actions-cache.cjs ./supabase-state.tar.zst 2>&1 || true
fi

# ── 9. Off-site mirror to Hugging Face Private Dataset (50 GB Vault) ───
# Throttled to every 30 min (HF_PUSH_INTERVAL, override with env): each push
# uploads the archive + a dated history copy, and every upload consumes vault
# storage — pushing every snapshot tick exhausted the free quota.
# FORCE_PUSH=1 (final backup at shutdown) always pushes so the newest state
# reaches HF before the session ends.
HF_INTERVAL="${HF_PUSH_INTERVAL:-1800}"
HF_MARKER=./.hf_push_last
HF_SHA_MARKER=./.hf_push_sha
if [ -s ./supabase-state.tar.zst ]; then
  if grep -q '^HF_TOKEN=.' .env 2>/dev/null || [ -n "${HF_TOKEN:-}" ]; then
    DO_HF=1
    CURRENT_HF_SHA=$(sha256sum ./supabase-state.tar.zst 2>/dev/null | cut -d' ' -f1)
    LAST_HF_SHA=$(cat "$HF_SHA_MARKER" 2>/dev/null || echo "")
    if [ "${FORCE_PUSH:-0}" != "1" ]; then
      if [ -n "$CURRENT_HF_SHA" ] && [ "$CURRENT_HF_SHA" = "$LAST_HF_SHA" ]; then
        DO_HF=0
        echo "  ℹ️  Hugging Face push skipped (state archive unchanged since last push)"
      elif [ -f "$HF_MARKER" ]; then
        LAST_HF=$(cat "$HF_MARKER" 2>/dev/null || echo 0)
        NOW=$(date +%s)
        if [[ "$LAST_HF" =~ ^[0-9]+$ ]] \
           && [ "$LAST_HF" -le "$NOW" ] \
           && [ $(( NOW - LAST_HF )) -lt $HF_INTERVAL ]; then
          DO_HF=0
          echo "  ℹ️  Hugging Face push skipped (last push < $((HF_INTERVAL / 60)) min ago)"
        fi
      fi
    fi
    if [ "$DO_HF" = 1 ]; then
      if bash utils/huggingface-backup.sh push ./supabase-state.tar.zst; then
        # Only stamp the throttle marker on success so a transient failure is
        # retried on the next snapshot instead of sitting out 30 minutes.
        date +%s > "$HF_MARKER"
        [ -n "$CURRENT_HF_SHA" ] && printf '%s' "$CURRENT_HF_SHA" > "$HF_SHA_MARKER"
      else
        echo "  ⚠️  Hugging Face backup failed; other backups preserved"
      fi
    fi
  fi
fi

# ── 10. Off-site mirror to Discord Webhook (Chunked Cloud Vault) ───────
if [ -s ./supabase-state.tar.zst ]; then
  if grep -q '^DISCORD_BACKUP_WEBHOOK=.' .env 2>/dev/null || [ -n "${DISCORD_BACKUP_WEBHOOK:-}" ]; then
    bash utils/discord-backup.sh push ./supabase-state.tar.zst || echo "  ⚠️  Discord backup failed; other backups preserved"
  fi
fi

