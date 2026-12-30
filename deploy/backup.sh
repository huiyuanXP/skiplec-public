#!/bin/sh
# Back up, check or restore the three local data volumes (postgres, objects,
# app). Before the first upgrade has imported the old checkout's backend/data
# into the app volume, a backup also carries that checkout directory (mounted
# at /data/checkout).
#
# Restore stages every archive entry under each volume's .restore directory,
# writes .restore-incomplete with the retry arguments to all three volume
# roots before replacing any volume, and removes the markers once every volume
# and the optional checkout are in place. A run that stops before replacing a
# volume withdraws the markers it wrote; markers left by an earlier
# interrupted restore stay until a restore completes. An interrupted
# replacement is therefore visible to check, backup and the user, and
# retrying the original archive always finishes the same replacement. A
# default restore writes .checkout-data-imported into the staged app volume so
# the next start uses only the archive's data. --with-checkout restores the
# archive's checkout directory for versions that read backend/data directly
# and keeps the saved current checkout under $BACKUP_ROOT.
#
# See deploy/README.md for the stop, backup and restore sequences.
#
# PostgreSQL rewrites its data directory while running, so copying it needs a
# cleanly stopped stack. DATA_ROOT and BACKUP_ROOT override the mount points so
# the script can run directly outside Docker.
set -eu

DATA_ROOT="${DATA_ROOT:-/data}"
BACKUP_ROOT="${BACKUP_ROOT:-/backups}"
VOLUMES="postgres objects app"
POSTGRES_DIR="$DATA_ROOT/postgres"
CHECKOUT_DIR="$DATA_ROOT/checkout"
RESTORE_MARKER=.restore-incomplete
IMPORT_MARKER=.checkout-data-imported

partial=""
listing_file=""
staging_active=0
# 1 while cleanup may withdraw the markers: the run stopped before replacing
# any volume, or every volume and the checkout are fully in place.
markers_removable=0

cleanup() {
  status=$?
  trap - EXIT HUP INT TERM
  if [ -n "$partial" ] && [ -e "$partial" ]; then
    rm -f "$partial"
  fi
  if [ -n "$listing_file" ] && [ -e "$listing_file" ]; then
    rm -f "$listing_file"
  fi
  if [ "$staging_active" = 1 ]; then
    for volume in $VOLUMES; do
      rm -rf "$DATA_ROOT/$volume/.restore"
    done
  fi
  if [ "$markers_removable" = 1 ]; then
    for volume in $VOLUMES; do
      rm -f "$DATA_ROOT/$volume/$RESTORE_MARKER"
    done
  fi
  exit "$status"
}

trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

die() {
  echo "$0: $*" >&2
  exit 1
}

# The container runs as root and would leave root-owned files on the host.
# Matching the script's owner lets the host user move or edit the backups.
owner_of() {
  stat -c '%u:%g' "$1" 2>/dev/null || stat -f '%u:%g' "$1"
}

mode_of() {
  stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"
}

match_script_owner() {
  script_owner="$(owner_of "$0" 2>/dev/null || true)"
  target_owner="$(owner_of "$1" 2>/dev/null || true)"
  if [ -n "$script_owner" ] && [ "$script_owner" != "$target_owner" ]; then
    chown "$script_owner" "$1"
  fi
}

# The directory inode holds the lock, so the volumes carry no lock file and a
# killed process releases it immediately. The postgres image provides flock;
# hosts without the command run without locking.
acquire_lock() {
  lock_mode="$1"
  if ! command -v flock >/dev/null 2>&1; then
    return 0
  fi
  if [ ! -d "$DATA_ROOT/app" ]; then
    return 0
  fi
  exec 9<"$DATA_ROOT/app"
  if ! flock -n "$lock_mode" 9; then
    echo "another backup or restore is running; wait for it to finish" >&2
    exit 1
  fi
}

check_stopped() {
  if [ -e "$POSTGRES_DIR/postmaster.pid" ]; then
    cat >&2 <<'EOF'
Found postmaster.pid in the database volume.
Stop the stack before copying or replacing data:
  docker compose -f deploy/docker-compose.local.yml down
If an unclean shutdown left postmaster.pid behind, recover only the database:
  docker compose -f deploy/docker-compose.local.yml up -d --wait db &&
  docker compose -f deploy/docker-compose.local.yml down
Then retry the backup or restore before starting the application.
EOF
    return 1
  fi
}

# A marker on any volume, or a postgres staging directory left on a fresh
# volume before PG_VERSION arrived, means a restore did not finish.
refuse_incomplete_restore() {
  interrupted=0
  retry_args=""
  for volume in $VOLUMES; do
    marker="$DATA_ROOT/$volume/$RESTORE_MARKER"
    if [ -f "$marker" ]; then
      interrupted=1
      if [ -z "$retry_args" ]; then
        retry_args="$(cat "$marker" 2>/dev/null || true)"
      fi
    fi
  done
  if [ -e "$POSTGRES_DIR/.restore" ] && [ ! -e "$POSTGRES_DIR/PG_VERSION" ]; then
    interrupted=1
  fi
  if [ "$interrupted" = 0 ]; then
    return 0
  fi
  {
    echo "A restore was interrupted, so the data volumes are incomplete."
    echo "Keep the stack stopped and run the restore again with the original backup:"
    echo "  docker compose -f deploy/docker-compose.local.yml down"
    echo "  docker compose -f deploy/docker-compose.local.yml run --rm restore ${retry_args:-<backup-file-name>}"
  } >&2
  exit 1
}

list_backups() {
  found=0
  for file in "$BACKUP_ROOT"/skiplec-*.tar.gz; do
    if [ -f "$file" ]; then
      echo "${file##*/}"
      found=1
    fi
  done
  if [ "$found" = 0 ]; then
    echo "(no backups in $BACKUP_ROOT)"
  fi
}

checkout_has_content() {
  for entry in "$CHECKOUT_DIR"/* "$CHECKOUT_DIR"/.[!.]* "$CHECKOUT_DIR"/..?*; do
    if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
      continue
    fi
    if [ "${entry##*/}" = ".gitkeep" ]; then
      continue
    fi
    return 0
  done
  return 1
}

save_checkout_backup() {
  mkdir -p "$BACKUP_ROOT"
  match_script_owner "$BACKUP_ROOT"
  stamp="$(date +%Y%m%d-%H%M%S)"
  checkout_name="checkout-$stamp.tar.gz"
  checkout_final="$BACKUP_ROOT/$checkout_name"
  if [ -e "$checkout_final" ]; then
    checkout_name="checkout-$stamp-$$.tar.gz"
    checkout_final="$BACKUP_ROOT/$checkout_name"
  fi
  if [ -e "$checkout_final" ]; then
    die "backup already exists: $checkout_final"
  fi
  partial="$BACKUP_ROOT/.partial-$checkout_name-$$"
  rm -f "$partial"
  tar -czf "$partial" -C "$DATA_ROOT" --exclude='checkout/.gitkeep' checkout
  gzip -t "$partial"
  tar -tzf "$partial" >/dev/null
  chmod 0600 "$partial"
  match_script_owner "$partial"
  mv "$partial" "$checkout_final"
  partial=""
  echo "saved the current backend/data: $checkout_name"
}

backup() {
  for volume in $VOLUMES; do
    if [ ! -d "$DATA_ROOT/$volume" ]; then
      die "nothing to back up: $DATA_ROOT/$volume is missing"
    fi
  done
  acquire_lock -x
  refuse_incomplete_restore
  check_stopped || exit 1
  if [ ! -f "$POSTGRES_DIR/PG_VERSION" ]; then
    die "nothing to back up: $POSTGRES_DIR/PG_VERSION is missing; start the stack once to create the database"
  fi
  mkdir -p "$BACKUP_ROOT"
  match_script_owner "$BACKUP_ROOT"
  name="skiplec-$(date +%Y%m%d-%H%M%S).tar.gz"
  final="$BACKUP_ROOT/$name"
  if [ -e "$final" ]; then
    die "backup already exists: $final"
  fi
  partial="$BACKUP_ROOT/.partial-$name-$$"
  rm -f "$partial"
  checkout=""
  if [ ! -e "$DATA_ROOT/app/$IMPORT_MARKER" ] && [ -d "$CHECKOUT_DIR" ]; then
    checkout=checkout
  fi
  tar -czf "$partial" -C "$DATA_ROOT" \
    --exclude='postgres/.restore' \
    --exclude='objects/.restore' \
    --exclude='app/.restore' \
    --exclude='checkout/.gitkeep' \
    postgres objects app ${checkout:+"$checkout"}
  gzip -t "$partial"
  tar -tzf "$partial" >/dev/null
  chmod 0600 "$partial"
  match_script_owner "$partial"
  mv "$partial" "$final"
  partial=""
  size="$(wc -c < "$final" | tr -d ' ')"
  echo "backup created: $name ($size bytes)"
}

check() {
  acquire_lock -s
  refuse_incomplete_restore
}

restore() {
  with_checkout=0
  if [ "${1:-}" = "--with-checkout" ]; then
    with_checkout=1
    shift
  fi
  name="${1:-}"
  if [ -z "$name" ]; then
    echo "usage: $0 restore [--with-checkout] <backup-file-name>" >&2
    echo "available backups in $BACKUP_ROOT:" >&2
    list_backups >&2
    exit 1
  fi
  if [ "$#" -gt 1 ]; then
    die "expected one backup file name after the options; quote a name that contains spaces"
  fi
  case "$name" in
    .|*/*|*..*)
      die "backup file name must be a plain file name in $BACKUP_ROOT: $name"
      ;;
  esac
  mkdir -p "$DATA_ROOT/app"
  acquire_lock -x
  check_stopped || exit 1
  archive="$BACKUP_ROOT/$name"
  if [ ! -f "$archive" ]; then
    die "backup not found: $name"
  fi
  if ! gzip -t "$archive" 2>/dev/null; then
    die "backup is not a readable gzip archive: $name"
  fi
  listing_file="$(mktemp "${TMPDIR:-/tmp}/skiplec-restore.XXXXXX")"
  if ! tar -tzf "$archive" >"$listing_file" 2>/dev/null; then
    die "backup is not a readable tar archive: $name"
  fi
  if ! grep -Eq '^(\./)?postgres/PG_VERSION$' "$listing_file"; then
    die "backup is missing postgres/PG_VERSION: $name"
  fi
  if ! grep -Eq '^(\./)?objects/?$' "$listing_file"; then
    die "backup is missing objects/: $name"
  fi
  if ! grep -Eq '^(\./)?app/?$' "$listing_file"; then
    die "backup is missing app/: $name"
  fi
  has_checkout=0
  if grep -Eq '^(\./)?checkout(/|$)' "$listing_file"; then
    has_checkout=1
  fi
  rm -f "$listing_file"
  listing_file=""

  if [ "$with_checkout" = 1 ] && [ "$has_checkout" = 1 ] && [ ! -d "$CHECKOUT_DIR" ]; then
    die "backup contains checkout/ but $CHECKOUT_DIR is missing"
  fi
  if [ "$with_checkout" = 1 ] && [ "$has_checkout" = 0 ]; then
    echo "backup has no checkout/; backend/data stays as it is"
  fi

  for volume in $VOLUMES; do
    mkdir -p "$DATA_ROOT/$volume"
    rm -rf "$DATA_ROOT/$volume/.restore"
  done
  staging_active=1
  for volume in $VOLUMES; do
    mkdir -p "$DATA_ROOT/$volume/.restore"
    tar -xzf "$archive" -C "$DATA_ROOT/$volume/.restore" "$volume"
  done
  app_staging="$DATA_ROOT/app/.restore"
  if [ "$has_checkout" = 1 ]; then
    tar -xzf "$archive" -C "$app_staging" checkout
    if [ "$with_checkout" = 0 ]; then
      # The archive predates the import, so the old checkout holds the newest
      # files and wins over what the archived app volume holds.
      cp -pPR "$app_staging/checkout/." "$app_staging/app/"
    fi
  fi
  if [ "$with_checkout" = 0 ]; then
    : > "$app_staging/app/$IMPORT_MARKER"
  fi
  sync

  if [ "$with_checkout" = 1 ] && [ "$has_checkout" = 1 ] && checkout_has_content; then
    save_checkout_backup
  fi
  # The marker text is printed as part of a command, so it has to survive pasting.
  retry_args="$name"
  case "$name" in
    *[!A-Za-z0-9._-]*)
      retry_args="'$(printf '%s' "$name" | sed "s/'/'\\\\''/g")'"
      ;;
  esac
  if [ "$with_checkout" = 1 ]; then
    retry_args="--with-checkout $retry_args"
  fi
  # Markers from an earlier interrupted restore stay until a restore completes.
  existing_markers=0
  for volume in $VOLUMES; do
    if [ -e "$DATA_ROOT/$volume/$RESTORE_MARKER" ]; then
      existing_markers=1
    fi
  done
  if [ "$existing_markers" = 0 ]; then
    markers_removable=1
  fi
  for volume in $VOLUMES; do
    printf '%s\n' "$retry_args" > "$DATA_ROOT/$volume/$RESTORE_MARKER"
  done
  sync
  check_stopped || exit 1
  markers_removable=0

  for volume in $VOLUMES; do
    target="$DATA_ROOT/$volume"
    staged="$target/.restore/$volume"
    staged_mode="$(mode_of "$staged")"
    staged_owner="$(owner_of "$staged" 2>/dev/null || true)"
    for entry in "$target"/* "$target"/.[!.]* "$target"/..?*; do
      if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
        continue
      fi
      case "${entry##*/}" in
        .restore|.restore-incomplete)
          continue
          ;;
      esac
      rm -rf "$entry"
    done
    for entry in "$staged"/* "$staged"/.[!.]* "$staged"/..?*; do
      if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
        continue
      fi
      case "${entry##*/}" in
        .restore|.restore-incomplete)
          continue
          ;;
      esac
      mv "$entry" "$target/"
    done
    # The volume root is the mount point the service uses (PGDATA for postgres),
    # so its archived mode and owner belong to the restore too.
    chmod "$staged_mode" "$target"
    if [ -n "$staged_owner" ]; then
      target_owner="$(owner_of "$target" 2>/dev/null || true)"
      if [ "$staged_owner" != "$target_owner" ]; then
        chown "$staged_owner" "$target"
      fi
    fi
  done
  sync

  if [ "$with_checkout" = 1 ] && [ "$has_checkout" = 1 ]; then
    staged_checkout="$app_staging/checkout"
    for entry in "$CHECKOUT_DIR"/* "$CHECKOUT_DIR"/.[!.]* "$CHECKOUT_DIR"/..?*; do
      if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
        continue
      fi
      if [ "${entry##*/}" = ".gitkeep" ]; then
        continue
      fi
      rm -rf "$entry"
    done
    for entry in "$staged_checkout"/* "$staged_checkout"/.[!.]* "$staged_checkout"/..?*; do
      if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
        continue
      fi
      cp -pPR "$entry" "$CHECKOUT_DIR/"
    done
    sync
  fi

  for volume in $VOLUMES; do
    rm -rf "$DATA_ROOT/$volume/.restore"
  done
  staging_active=0
  sync
  # Every volume and the checkout are in place, so cleanup may withdraw the markers.
  markers_removable=1
  for volume in $VOLUMES; do
    rm -f "$DATA_ROOT/$volume/$RESTORE_MARKER"
  done
  sync
  echo "restore complete: $name"
  echo "start the stack: docker compose -f deploy/docker-compose.local.yml up -d"
}

case "${1:-}" in
  backup)
    backup
    ;;
  check)
    check
    ;;
  restore)
    shift
    restore "$@"
    ;;
  *)
    echo "usage: $0 backup | check | restore [--with-checkout] <backup-file-name>" >&2
    exit 1
    ;;
esac
