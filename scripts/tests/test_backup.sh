#!/usr/bin/env bash
# deploy/backup.sh backs up and restores the data volumes, and refuses any
# operation that would copy while the database runs or overwrite good data.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT_DIR/deploy/backup.sh"
REAL_MV="$(command -v mv)"
REAL_RM="$(command -v rm)"
REAL_TAR="$(command -v tar)"

umask 077
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

DATA="$TMP_DIR/data"
BACKUPS="$TMP_DIR/backups"
OUTPUT="$TMP_DIR/output"

run() {
  env -i PATH="$PATH" DATA_ROOT="$DATA" BACKUP_ROOT="$BACKUPS" \
    sh "$SCRIPT" "$@" >"$OUTPUT" 2>&1
}

run_with_path() {
  path="$1"
  shift
  env -i PATH="$path" DATA_ROOT="$DATA" BACKUP_ROOT="$BACKUPS" \
    sh "$SCRIPT" "$@" >"$OUTPUT" 2>&1
}

wait_for_file() {
  tries=0
  while [ ! -e "$1" ]; do
    tries=$((tries + 1))
    if [ "$tries" -ge 10 ]; then
      fail "timed out waiting for $1"
    fi
    sleep 1
  done
}

fail() {
  echo "$1" >&2
  cat "$OUTPUT" >&2
  exit 1
}

mode_of() {
  stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"
}

reset_backups() {
  rm -rf "$BACKUPS"
  mkdir -p "$BACKUPS"
}

seed_data() {
  rm -rf "$DATA"
  mkdir -p "$DATA/postgres/base/1" "$DATA/objects/bucket" "$DATA/app/nested"
  printf '15\n' >"$DATA/postgres/PG_VERSION"
  printf 'table-bytes\n' >"$DATA/postgres/base/1/table"
  printf 'object-bytes\n' >"$DATA/objects/bucket/file.bin"
  printf '{"secret":"value"}\n' >"$DATA/app/settings.json"
  printf 'nested\n' >"$DATA/app/nested/note.md"
  printf 'hidden\n' >"$DATA/app/.hidden"
  chmod 600 "$DATA/postgres/PG_VERSION" "$DATA/objects/bucket/file.bin" "$DATA/app/settings.json"
  chmod 700 "$DATA/objects/bucket" "$DATA/app/nested"
  chmod 700 "$DATA/postgres" "$DATA/objects" "$DATA/app"
}

make_archive() {
  tar -czf "$BACKUPS/$1" -C "$TMP_DIR/stub" "${@:2}"
}

# Empty data has nothing to copy.
reset_backups
mkdir -p "$DATA/postgres" "$DATA/objects" "$DATA/app"
if run backup; then
  fail "expected backup without PG_VERSION to fail"
fi
grep -q 'PG_VERSION' "$OUTPUT" || fail "expected the missing PG_VERSION message"
[ -z "$(ls -A "$BACKUPS")" ] || fail "refused backup wrote files into $BACKUPS"

seed_data
mkdir -p "$DATA/postgres/.restore" "$DATA/objects/.restore" "$DATA/app/.restore"
printf 'stale\n' >"$DATA/app/.restore/stale"
reset_backups

run backup || fail "expected backup to succeed"
grep -Eq 'skiplec-[0-9]{8}-[0-9]{6}\.tar\.gz \([0-9]+ bytes\)' "$OUTPUT" \
  || fail "expected backup output to name the file and its size"
archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
name="${archive##*/}"
[ "$(mode_of "$archive")" = 600 ] || fail "expected the backup file mode to be 0600"
[ -z "$(ls -A "$BACKUPS" | grep '^\.partial-' || true)" ] || fail "expected no partial file left"
tar -tzf "$archive" >"$TMP_DIR/listing"
if grep -q '\.restore' "$TMP_DIR/listing"; then
  fail "expected the backup to exclude .restore"
fi

# A leftover postmaster.pid means the database was not stopped cleanly.
: >"$DATA/postgres/postmaster.pid"
cp -R "$DATA" "$TMP_DIR/before-running"
if run backup; then
  fail "expected backup with postmaster.pid to fail"
fi
grep -q 'docker compose -f deploy/docker-compose.local.yml down' "$OUTPUT" \
  || fail "expected the stop-stack instruction"
grep -q 'up -d' "$OUTPUT" || fail "expected the start-and-stop instruction"
[ "$(ls -A "$BACKUPS")" = "$name" ] || fail "refused backup wrote a file"
if run restore "$name"; then
  fail "expected restore with postmaster.pid to fail"
fi
diff -r "$TMP_DIR/before-running" "$DATA" >/dev/null \
  || fail "refused restore changed data"
rm -f "$DATA/postgres/postmaster.pid"
rm -rf "$TMP_DIR/before-running"

# Round trip: mutate the live data, restore, and expect the backed-up tree back.
rm -rf "$DATA/postgres/.restore" "$DATA/objects/.restore" "$DATA/app/.restore"
cp -R "$DATA" "$TMP_DIR/original"
: >"$TMP_DIR/original/app/.checkout-data-imported"
printf 'changed\n' >"$DATA/postgres/PG_VERSION"
rm -f "$DATA/objects/bucket/file.bin"
rm -rf "$DATA/app/nested"
printf 'extra\n' >"$DATA/app/extra.txt"
printf 'extra-hidden\n' >"$DATA/app/.extra"
mkdir -p "$DATA/app/other"
printf 'x\n' >"$DATA/app/other/y"
chmod 755 "$DATA/postgres" "$DATA/objects" "$DATA/app"

run restore "$name" || fail "expected restore to succeed"
diff -r "$TMP_DIR/original" "$DATA" >/dev/null \
  || fail "restored tree differs from the backup"
if [ -e "$DATA/app/extra.txt" ]; then
  fail "expected extra files to disappear"
fi
[ "$(cat "$DATA/objects/bucket/file.bin")" = "object-bytes" ] \
  || fail "expected deleted files to come back"
[ "$(mode_of "$DATA/postgres/PG_VERSION")" = 600 ] || fail "expected file mode 0600 restored"
[ "$(mode_of "$DATA/objects/bucket")" = 700 ] || fail "expected directory mode 0700 restored"
for volume in postgres objects app; do
  [ "$(mode_of "$DATA/$volume")" = 700 ] || fail "expected $volume root mode 0700 restored"
done
grep -q 'up -d' "$OUTPUT" || fail "expected restore to tell the user to start the stack"

# Every refusal below must leave the restored data byte-for-byte untouched.
cp -R "$DATA" "$TMP_DIR/guard"
guard() {
  diff -r "$TMP_DIR/guard" "$DATA" >/dev/null \
    || fail "refused restore changed data: $1"
}

if run restore; then
  fail "expected restore without a file name to fail"
fi
grep -q "$name" "$OUTPUT" || fail "expected restore without a file name to list $name"
guard "no argument"

for bad_name in "../$name" "sub/$name" ".." "."; do
  if run restore "$bad_name"; then
    fail "expected restore to reject $bad_name"
  fi
  grep -q 'plain file name' "$OUTPUT" || fail "expected the file name rejection message"
  guard "$bad_name"
done

if run restore "missing.tar.gz"; then
  fail "expected restore to reject a missing backup"
fi
guard "missing backup"

printf 'not gzip\n' >"$BACKUPS/corrupt.tar.gz"
if run restore "corrupt.tar.gz"; then
  fail "expected restore to reject a corrupt gzip archive"
fi
grep -q 'gzip' "$OUTPUT" || fail "expected the corrupt gzip message"
guard "corrupt gzip"

printf 'not a tar archive\n' | gzip >"$BACKUPS/garbage.tar.gz"
if run restore "garbage.tar.gz"; then
  fail "expected restore to reject a valid gzip that is not a tar archive"
fi
guard "garbage tar"

rm -rf "$TMP_DIR/stub"
mkdir -p "$TMP_DIR/stub/postgres" "$TMP_DIR/stub/objects" "$TMP_DIR/stub/app"
printf 'other\n' >"$TMP_DIR/stub/postgres/other"
make_archive missing-pg.tar.gz postgres objects app
if run restore "missing-pg.tar.gz"; then
  fail "expected restore to reject an archive without postgres/PG_VERSION"
fi
grep -q 'PG_VERSION' "$OUTPUT" || fail "expected the missing PG_VERSION archive message"
guard "missing PG_VERSION"

rm -rf "$TMP_DIR/stub"
mkdir -p "$TMP_DIR/stub/postgres" "$TMP_DIR/stub/app"
printf '15\n' >"$TMP_DIR/stub/postgres/PG_VERSION"
make_archive missing-objects.tar.gz postgres app
if run restore "missing-objects.tar.gz"; then
  fail "expected restore to reject an archive without objects/"
fi
grep -q 'objects/' "$OUTPUT" || fail "expected the missing objects/ archive message"
guard "missing objects/"

rm -rf "$TMP_DIR/stub"
mkdir -p "$TMP_DIR/stub/postgres" "$TMP_DIR/stub/objects"
printf '15\n' >"$TMP_DIR/stub/postgres/PG_VERSION"
make_archive missing-app.tar.gz postgres objects
if run restore "missing-app.tar.gz"; then
  fail "expected restore to reject an archive without app/"
fi
grep -q 'app/' "$OUTPUT" || fail "expected the missing app/ archive message"
guard "missing app/"

# Before the first upgrade imports the checkout, the backup carries the
# checkout's backend/data and restore merges it into the app volume.
reset_backups
seed_data
mkdir -p "$DATA/checkout/users/learner/tasks/task-1"
printf 'checkout-note\n' >"$DATA/checkout/users/learner/tasks/task-1/note.md"
printf 'checkout-object\n' >"$DATA/checkout/users/learner/tasks/task-1/file.bin"
printf 'keep\n' >"$DATA/checkout/.gitkeep"
chmod 600 "$DATA/checkout/users/learner/tasks/task-1/note.md" \
  "$DATA/checkout/users/learner/tasks/task-1/file.bin"
chmod 700 "$DATA/checkout/users/learner/tasks/task-1"
cp -R "$DATA" "$TMP_DIR/checkout-before"
run backup || fail "expected the pre-upgrade backup to succeed"
checkout_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
checkout_name="${checkout_archive##*/}"
tar -tzf "$checkout_archive" >"$TMP_DIR/checkout-listing"
grep -Fxq 'checkout/users/learner/tasks/task-1/note.md' "$TMP_DIR/checkout-listing" \
  || fail "expected the pre-upgrade backup to include checkout files"
if grep -Eq '^(\./)?checkout/\.gitkeep$' "$TMP_DIR/checkout-listing"; then
  fail "expected the pre-upgrade backup to exclude checkout/.gitkeep"
fi
diff -r "$TMP_DIR/checkout-before" "$DATA" >/dev/null \
  || fail "expected the pre-upgrade backup to leave data volumes unchanged"

rm -rf "$DATA/postgres" "$DATA/objects" "$DATA/app"
run restore "$checkout_name" || fail "expected restoring the pre-upgrade backup to succeed"
[ "$(cat "$DATA/app/users/learner/tasks/task-1/note.md")" = checkout-note ] \
  || fail "expected checkout files to land in the app volume"
[ "$(cat "$DATA/app/users/learner/tasks/task-1/file.bin")" = checkout-object ] \
  || fail "expected nested checkout files to land in the app volume"
[ "$(mode_of "$DATA/app/users/learner/tasks/task-1/note.md")" = 600 ] \
  || fail "expected restored checkout file mode 0600"
[ "$(mode_of "$DATA/app/users/learner/tasks/task-1/file.bin")" = 600 ] \
  || fail "expected restored nested checkout file mode 0600"
[ "$(mode_of "$DATA/app/users/learner/tasks/task-1")" = 700 ] \
  || fail "expected restored checkout directory mode 0700"
[ -f "$DATA/app/.checkout-data-imported" ] || fail "expected restore to write the import marker"
[ ! -e "$DATA/app/.restore" ] || fail "expected restore not to leave .restore"
[ ! -e "$DATA/app/checkout" ] || fail "expected restore not to leave checkout in the app volume"

# With the import marker present, the backup holds only the three volumes.
reset_backups
: >"$DATA/app/.checkout-data-imported"
run backup || fail "expected a marked backup to succeed"
marked_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
if tar -tzf "$marked_archive" | grep -Eq '^(\./)?checkout($|/)'; then
  fail "expected a marked backup to exclude checkout"
fi

# Without a checkout directory, the backup keeps the three volume entries.
reset_backups
rm -f "$DATA/app/.checkout-data-imported"
rm -rf "$DATA/checkout"
run backup || fail "expected a backup without checkout to succeed"
plain_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
if tar -tzf "$plain_archive" | grep -Eq '^(\./)?checkout($|/)'; then
  fail "expected no checkout without a checkout directory"
fi

# End to end: a result stored only in the old checkout survives backup and
# restore, the later import keeps it, and a user deletion stays deleted.
reset_backups
rm -rf "$DATA" "$TMP_DIR/e2e-empty"
mkdir -p "$DATA/postgres" "$DATA/objects" "$DATA/app" "$DATA/checkout/only" "$TMP_DIR/e2e-empty"
printf '15\n' >"$DATA/postgres/PG_VERSION"
printf 'checkout-only\n' >"$DATA/checkout/only/result.md"
chmod 600 "$DATA/checkout/only/result.md"
printf 'keep\n' >"$TMP_DIR/e2e-empty/.gitkeep"
run backup || fail "expected the end-to-end backup to succeed"
e2e_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
e2e_name="${e2e_archive##*/}"
rm -rf "$DATA/postgres" "$DATA/objects" "$DATA/app"
run restore "$e2e_name" || fail "expected the end-to-end restore to succeed"
[ "$(cat "$DATA/app/only/result.md")" = checkout-only ] \
  || fail "expected the checkout file in the restored app volume"
env -i PATH="$PATH" CHECKOUT_DATA_SOURCE="$TMP_DIR/e2e-empty" APP_DATA_TARGET="$DATA/app" \
  bash "$ROOT_DIR/backend/scripts/import_checkout_data.sh" >"$OUTPUT" 2>&1 \
  || fail "expected the checkout import to succeed"
[ "$(cat "$DATA/app/only/result.md")" = checkout-only ] \
  || fail "expected the restored file to survive the import"
[ -f "$DATA/app/.checkout-data-imported" ] || fail "expected the import to write the marker"
rm -f "$DATA/app/only/result.md"
env -i PATH="$PATH" CHECKOUT_DATA_SOURCE="$DATA/checkout" APP_DATA_TARGET="$DATA/app" \
  bash "$ROOT_DIR/backend/scripts/import_checkout_data.sh" >"$OUTPUT" 2>&1 \
  || fail "expected the second checkout import to succeed"
[ ! -e "$DATA/app/only/result.md" ] || fail "expected the deleted file to stay deleted"
reset_backups
run backup || fail "expected the post-import backup to succeed"
post_import_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
if tar -tzf "$post_import_archive" | grep -Eq '(^|/)result\.md$'; then
  fail "expected the post-import backup to leave the deleted file out"
fi
if tar -tzf "$post_import_archive" | grep -Eq '^(\./)?checkout($|/)'; then
  fail "expected the post-import backup to exclude checkout"
fi

# An interrupted restore keeps markers on all three volumes, blocks backup and
# check, and a retry with the original archive completes the replacement.
interrupted_restore_case() {
  signal="$1"
  reset_backups
  rm -rf "$DATA"
  mkdir -p "$DATA/postgres/base/1" "$DATA/objects/bucket" "$DATA/app/nested"
  printf '15\n' >"$DATA/postgres/PG_VERSION"
  printf 'A-table\n' >"$DATA/postgres/base/1/table"
  printf 'A-object\n' >"$DATA/objects/bucket/file.bin"
  printf 'A-note\n' >"$DATA/app/nested/note.md"
  run backup || fail "expected the A backup to succeed"
  a_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
  a_name="${a_archive##*/}"
  rm -rf "$TMP_DIR/snapshot-a"
  cp -R "$DATA" "$TMP_DIR/snapshot-a"
  : >"$TMP_DIR/snapshot-a/app/.checkout-data-imported"

  printf 'B-table\n' >"$DATA/postgres/base/1/table"
  rm -rf "$DATA/objects/bucket"
  mkdir -p "$DATA/objects/bucket"
  printf 'B-object\n' >"$DATA/objects/bucket/file.bin"
  printf 'B-note\n' >"$DATA/app/nested/note.md"
  printf 'B-extra\n' >"$DATA/app/extra.txt"

  rm -rf "$TMP_DIR/wrap-mv"
  mkdir -p "$TMP_DIR/wrap-mv"
  flag="$TMP_DIR/mv-signalled-$signal"
  done_file="$TMP_DIR/mv-done-$signal"
  rm -f "$flag" "$done_file"
  cat >"$TMP_DIR/wrap-mv/mv" <<EOF
#!/bin/sh
case "\$1" in
  */objects/.restore/*)
    if [ ! -e "$flag" ]; then
      : >"$flag"
      kill -s $signal "\$PPID"
    fi
    ;;
esac
"$REAL_MV" "\$@"
status=\$?
: >"$done_file"
exit \$status
EOF
  chmod +x "$TMP_DIR/wrap-mv/mv"

  if run_with_path "$TMP_DIR/wrap-mv:$PATH" restore "$a_name"; then
    fail "expected the $signal interrupted restore to fail"
  fi
  wait_for_file "$done_file"
  for volume in postgres objects app; do
    [ -f "$DATA/$volume/.restore-incomplete" ] \
      || fail "expected the $volume marker after $signal interruption"
  done
  if run backup; then
    fail "expected backup after $signal interruption to fail"
  fi
  [ "$(ls -A "$BACKUPS")" = "$a_name" ] \
    || fail "expected backup after $signal interruption to write no archive"
  if run check; then
    fail "expected check after $signal interruption to fail"
  fi
  grep -q 'A restore was interrupted' "$OUTPUT" \
    || fail "expected the interrupted restore message for $signal"
  grep -q "$a_name" "$OUTPUT" \
    || fail "expected the interrupted restore message to name $a_name for $signal"

  # A retry that fails before replacing anything keeps the volumes marked,
  # both before the new markers are written and after they replace the old ones.
  for fail_sync in 1 2; do
    rm -rf "$TMP_DIR/wrap-sync"
    mkdir -p "$TMP_DIR/wrap-sync"
    sync_count="$TMP_DIR/sync-count-$signal-$fail_sync"
    rm -f "$sync_count"
    cat >"$TMP_DIR/wrap-sync/sync" <<EOF
#!/bin/sh
count=0
if [ -f "$sync_count" ]; then
  count="\$(cat "$sync_count")"
fi
count=\$((count + 1))
printf '%s\n' "\$count" >"$sync_count"
if [ "\$count" = "$fail_sync" ]; then
  exit 5
fi
exit 0
EOF
    chmod +x "$TMP_DIR/wrap-sync/sync"
    if run_with_path "$TMP_DIR/wrap-sync:$PATH" restore "$a_name"; then
      fail "expected the failed $signal retry (sync $fail_sync) to fail"
    fi
    if run check; then
      fail "expected check to refuse after the failed $signal retry (sync $fail_sync)"
    fi
  done

  run restore "$a_name" || fail "expected the $signal restore retry to succeed"
  diff -r "$TMP_DIR/snapshot-a" "$DATA" >/dev/null \
    || fail "expected the $signal restore retry to bring back A"
  for volume in postgres objects app; do
    [ ! -e "$DATA/$volume/.restore" ] \
      || fail "expected no .restore after the $signal retry"
    [ ! -e "$DATA/$volume/.restore-incomplete" ] \
      || fail "expected no marker after the $signal retry"
  done
  run check || fail "expected check after the $signal retry to succeed"
  reset_backups
  run backup || fail "expected backup after the $signal retry to succeed"
}

interrupted_restore_case TERM
interrupted_restore_case KILL

# A fresh volume killed while unpacking postgres leaves postgres/.restore
# without PG_VERSION, which check reports as an interrupted restore.
reset_backups
rm -rf "$DATA"
mkdir -p "$DATA/postgres/base/1" "$DATA/objects/bucket" "$DATA/app"
printf '15\n' >"$DATA/postgres/PG_VERSION"
printf 'fresh-table\n' >"$DATA/postgres/base/1/table"
printf 'fresh-object\n' >"$DATA/objects/bucket/file.bin"
printf 'fresh-note\n' >"$DATA/app/note.md"
run backup || fail "expected the fresh-volume backup to succeed"
fresh_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
fresh_name="${fresh_archive##*/}"
rm -rf "$TMP_DIR/snapshot-fresh"
cp -R "$DATA" "$TMP_DIR/snapshot-fresh"
: >"$TMP_DIR/snapshot-fresh/app/.checkout-data-imported"
rm -rf "$DATA"
mkdir -p "$DATA/postgres" "$DATA/objects" "$DATA/app"

rm -rf "$TMP_DIR/wrap-tar-fresh"
mkdir -p "$TMP_DIR/wrap-tar-fresh"
count_file="$TMP_DIR/tar-count-fresh"
rm -f "$count_file"
cat >"$TMP_DIR/wrap-tar-fresh/tar" <<EOF
#!/bin/sh
case "\$1" in
  -x*)
    count=0
    [ -f "$count_file" ] && count="\$(cat "$count_file")"
    count=\$((count + 1))
    printf '%s\n' "\$count" >"$count_file"
    if [ "\$count" = 2 ]; then
      kill -KILL "\$PPID"
      exit 137
    fi
    ;;
esac
exec "$REAL_TAR" "\$@"
EOF
chmod +x "$TMP_DIR/wrap-tar-fresh/tar"

if run_with_path "$TMP_DIR/wrap-tar-fresh:$PATH" restore "$fresh_name"; then
  fail "expected the fresh unpack kill to fail the restore"
fi
if run check; then
  fail "expected check to refuse a fresh volume killed during unpack"
fi
grep -q 'A restore was interrupted' "$OUTPUT" \
  || fail "expected the fresh unpack kill message"
grep -q '<backup-file-name>' "$OUTPUT" \
  || fail "expected the fresh unpack kill message to show the archive placeholder"
run restore "$fresh_name" || fail "expected the fresh volume retry to succeed"
diff -r "$TMP_DIR/snapshot-fresh" "$DATA" >/dev/null \
  || fail "expected the fresh volume retry to restore the archive"
for volume in postgres objects app; do
  [ ! -e "$DATA/$volume/.restore-incomplete" ] \
    || fail "expected no marker after the fresh volume retry"
done
run check || fail "expected check after the fresh volume retry to succeed"

# A failure while unpacking before any marker is written leaves the volumes,
# the checkout and the backups as they were.
reset_backups
rm -rf "$DATA"
mkdir -p "$DATA/postgres/base/1" "$DATA/objects/bucket" "$DATA/app"
printf '15\n' >"$DATA/postgres/PG_VERSION"
printf 'A-table\n' >"$DATA/postgres/base/1/table"
printf 'A-object\n' >"$DATA/objects/bucket/file.bin"
printf 'A-note\n' >"$DATA/app/note.md"
run backup || fail "expected the pre-replacement backup to succeed"
pre_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
pre_name="${pre_archive##*/}"
rm -rf "$TMP_DIR/snapshot-pre"
cp -R "$DATA" "$TMP_DIR/snapshot-pre"
: >"$TMP_DIR/snapshot-pre/app/.checkout-data-imported"

printf 'B-table\n' >"$DATA/postgres/base/1/table"
rm -rf "$DATA/objects/bucket"
mkdir -p "$DATA/objects/bucket"
printf 'B-object\n' >"$DATA/objects/bucket/file.bin"
printf 'B-note\n' >"$DATA/app/note.md"
printf 'B-extra\n' >"$DATA/app/extra.txt"
rm -rf "$TMP_DIR/snapshot-before-fail"
cp -R "$DATA" "$TMP_DIR/snapshot-before-fail"

rm -rf "$TMP_DIR/wrap-tar-fail"
mkdir -p "$TMP_DIR/wrap-tar-fail"
cat >"$TMP_DIR/wrap-tar-fail/tar" <<EOF
#!/bin/sh
case "\$1" in
  -x*)
    case "\$*" in
      *"/objects/.restore"*) exit 2 ;;
    esac
    ;;
esac
exec "$REAL_TAR" "\$@"
EOF
chmod +x "$TMP_DIR/wrap-tar-fail/tar"

if run_with_path "$TMP_DIR/wrap-tar-fail:$PATH" restore "$pre_name"; then
  fail "expected the failed unpack to fail the restore"
fi
diff -r "$TMP_DIR/snapshot-before-fail" "$DATA" >/dev/null \
  || fail "expected the failed unpack to leave the volumes unchanged"
for volume in postgres objects app; do
  [ ! -e "$DATA/$volume/.restore-incomplete" ] \
    || fail "expected no marker after the failed unpack"
  [ ! -e "$DATA/$volume/.restore" ] \
    || fail "expected no .restore after the failed unpack"
done
run check || fail "expected check after the failed unpack to pass"

# A database that starts while the archive is unpacked stops the restore before
# any replacement, and the untouched volumes stay usable.
mkdir -p "$TMP_DIR/wrap-sync-pid"
cat >"$TMP_DIR/wrap-sync-pid/sync" <<EOF
#!/bin/sh
: >"$DATA/postgres/postmaster.pid"
EOF
chmod +x "$TMP_DIR/wrap-sync-pid/sync"
if run_with_path "$TMP_DIR/wrap-sync-pid:$PATH" restore "$pre_name"; then
  fail "expected restore to stop when the database started during unpacking"
fi
rm -f "$DATA/postgres/postmaster.pid"
diff -r "$TMP_DIR/snapshot-before-fail" "$DATA" >/dev/null \
  || fail "expected the stopped restore to leave the volumes unchanged and unmarked"
run restore "$pre_name" || fail "expected the retry after the failed unpack to succeed"
diff -r "$TMP_DIR/snapshot-pre" "$DATA" >/dev/null \
  || fail "expected the retry after the failed unpack to restore the archive"
for volume in postgres objects app; do
  [ ! -e "$DATA/$volume/.restore-incomplete" ] \
    || fail "expected no marker after the unpack retry"
done

# A failure while removing a completed restore's markers leaves no marker,
# because every volume and the checkout are already in place.
reset_backups
rm -rf "$DATA"
mkdir -p "$DATA/postgres" "$DATA/objects/bucket" "$DATA/app"
printf '15\n' >"$DATA/postgres/PG_VERSION"
printf 'M-object\n' >"$DATA/objects/bucket/file.bin"
printf 'M-note\n' >"$DATA/app/note.md"
run backup || fail "expected the marker-removal archive backup to succeed"
marker_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
marker_name="${marker_archive##*/}"
rm -rf "$TMP_DIR/snapshot-marker"
cp -R "$DATA" "$TMP_DIR/snapshot-marker"
: >"$TMP_DIR/snapshot-marker/app/.checkout-data-imported"

rm -rf "$TMP_DIR/wrap-rm"
mkdir -p "$TMP_DIR/wrap-rm"
rm_flag="$TMP_DIR/rm-marker-failed"
rm -f "$rm_flag"
cat >"$TMP_DIR/wrap-rm/rm" <<EOF
#!/bin/sh
if [ ! -e "$rm_flag" ]; then
  case "\$*" in
    *"/objects/.restore-incomplete"*)
      : >"$rm_flag"
      exit 1
      ;;
  esac
fi
exec "$REAL_RM" "\$@"
EOF
chmod +x "$TMP_DIR/wrap-rm/rm"
if run_with_path "$TMP_DIR/wrap-rm:$PATH" restore "$marker_name"; then
  fail "expected the marker-removal failure to fail the restore"
fi
diff -r "$TMP_DIR/snapshot-marker" "$DATA" >/dev/null \
  || fail "expected the marker-removal failure to leave the restored data"
for volume in postgres objects app; do
  [ ! -e "$DATA/$volume/.restore-incomplete" ] \
    || fail "expected no marker after the failed marker removal"
  [ ! -e "$DATA/$volume/.restore" ] \
    || fail "expected no .restore after the failed marker removal"
done
run check || fail "expected check after the failed marker removal to pass"

# One operation at a time: a held app-directory lock rejects backup, restore
# and check without changing data.
if command -v flock >/dev/null 2>&1; then
  reset_backups
  seed_data
  run backup || fail "expected the lock-test backup to succeed"
  lock_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
  lock_name="${lock_archive##*/}"
  rm -rf "$TMP_DIR/lock-before"
  cp -R "$DATA" "$TMP_DIR/lock-before"

  ( exec 8<"$DATA/app"; flock -x 8; sleep 3 ) &
  lock_pid=$!
  tries=0
  while ( exec 8<"$DATA/app"; flock -n -x 8 ); do
    tries=$((tries + 1))
    if [ "$tries" -ge 10 ]; then
      fail "expected the lock holder to acquire the app directory lock"
    fi
    sleep 1
  done

  if run backup; then
    fail "expected backup to refuse while the lock is held"
  fi
  grep -q 'another backup or restore is running; wait for it to finish' "$OUTPUT" \
    || fail "expected the backup lock message"
  [ "$(ls -A "$BACKUPS")" = "$lock_name" ] \
    || fail "expected the refused backup to write no archive"
  if run restore "$lock_name"; then
    fail "expected restore to refuse while the lock is held"
  fi
  grep -q 'another backup or restore is running; wait for it to finish' "$OUTPUT" \
    || fail "expected the restore lock message"
  diff -r "$TMP_DIR/lock-before" "$DATA" >/dev/null \
    || fail "expected the refused restore to leave data unchanged"
  if run check; then
    fail "expected check to refuse while the lock is held"
  fi
  grep -q 'another backup or restore is running; wait for it to finish' "$OUTPUT" \
    || fail "expected the check lock message"
  diff -r "$TMP_DIR/lock-before" "$DATA" >/dev/null \
    || fail "expected the refused check to leave data unchanged"

  wait "$lock_pid" || true
  run restore "$lock_name" || fail "expected restore to succeed after the lock is released"
  run check || fail "expected check to succeed after the lock is released"
  reset_backups
  run backup || fail "expected backup to succeed after the lock is released"
fi

# A default restore writes the import marker so the next start uses only what
# the archive holds, even when the checkout gained files after the backup.
reset_backups
rm -rf "$DATA"
mkdir -p "$DATA/postgres" "$DATA/objects" "$DATA/app" "$DATA/checkout/only"
printf '15\n' >"$DATA/postgres/PG_VERSION"
printf 'archived-result\n' >"$DATA/checkout/only/result.md"
printf 'keep\n' >"$DATA/checkout/.gitkeep"
run backup || fail "expected the archive-only backup to succeed"
archive_only="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
archive_only_name="${archive_only##*/}"
printf 'new-after-backup\n' >"$DATA/checkout/only/new.md"
printf 'later\n' >"$DATA/checkout/later.md"
rm -rf "$DATA/postgres" "$DATA/objects" "$DATA/app"
run restore "$archive_only_name" || fail "expected the archive-only restore to succeed"
[ "$(cat "$DATA/app/only/result.md")" = archived-result ] \
  || fail "expected the archived checkout file in the app volume"
[ -f "$DATA/app/.checkout-data-imported" ] \
  || fail "expected the default restore to write the import marker"
env -i PATH="$PATH" CHECKOUT_DATA_SOURCE="$DATA/checkout" APP_DATA_TARGET="$DATA/app" \
  bash "$ROOT_DIR/backend/scripts/import_checkout_data.sh" >"$OUTPUT" 2>&1 \
  || fail "expected the archive-only import to succeed"
[ ! -e "$DATA/app/only/new.md" ] \
  || fail "expected the import to skip checkout files added after the backup"
[ ! -e "$DATA/app/later.md" ] \
  || fail "expected the import to skip later checkout files"

# Rolling back to a version that reads checkout directly restores the checkouts
# from the archive, saves the current checkout, and a later upgrade imports the
# old checkout again.
reset_backups
rm -rf "$DATA"
mkdir -p "$DATA/postgres" "$DATA/objects" "$DATA/app" "$DATA/checkout/only"
printf '15\n' >"$DATA/postgres/PG_VERSION"
printf 'checkout-only\n' >"$DATA/checkout/only/result.md"
printf 'keep\n' >"$DATA/checkout/.gitkeep"
run backup || fail "expected the rollback archive backup to succeed"
rollback_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
rollback_name="${rollback_archive##*/}"
rm -rf "$DATA/checkout/only"
printf 'later\n' >"$DATA/checkout/later.md"
printf 'imported\n' >"$DATA/app/only-result.txt"
: >"$DATA/app/.checkout-data-imported"
run restore --with-checkout "$rollback_name" \
  || fail "expected the --with-checkout restore to succeed"
grep -q 'saved the current backend/data:' "$OUTPUT" \
  || fail "expected the --with-checkout restore to save the current checkout"
saved_count="$(ls "$BACKUPS"/checkout-*.tar.gz | wc -l | tr -d ' ')"
[ "$saved_count" = 1 ] || fail "expected one saved checkout archive"
saved_checkout="$(ls "$BACKUPS"/checkout-*.tar.gz)"
[ "$(mode_of "$saved_checkout")" = 600 ] \
  || fail "expected the saved checkout archive mode to be 0600"
tar -tzf "$saved_checkout" >"$TMP_DIR/saved-listing"
grep -Fxq 'checkout/later.md' "$TMP_DIR/saved-listing" \
  || fail "expected the saved checkout archive to contain later.md"
if grep -Eq '^(\./)?checkout/\.gitkeep$' "$TMP_DIR/saved-listing"; then
  fail "expected the saved checkout archive to exclude checkout/.gitkeep"
fi
rm -rf "$TMP_DIR/expected-checkout"
mkdir -p "$TMP_DIR/expected-checkout"
tar -xzf "$rollback_archive" -C "$TMP_DIR/expected-checkout" checkout
printf 'keep\n' >"$TMP_DIR/expected-checkout/checkout/.gitkeep"
diff -r "$TMP_DIR/expected-checkout/checkout" "$DATA/checkout" >/dev/null \
  || fail "expected --with-checkout to make the checkout match the archive"
[ ! -e "$DATA/app/.checkout-data-imported" ] \
  || fail "expected --with-checkout not to write the import marker"

printf 'old-version-edit\n' >"$DATA/checkout/only/result.md"
printf 'added\n' >"$DATA/checkout/only/added.md"
rm -f "$BACKUPS/$rollback_name"
run backup || fail "expected the rollback backup to succeed"
rollback_backup="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
tar -tzf "$rollback_backup" >"$TMP_DIR/rollback-listing"
grep -Fxq 'checkout/only/result.md' "$TMP_DIR/rollback-listing" \
  || fail "expected the rollback backup to include the rewritten checkout file"
grep -Fxq 'checkout/only/added.md' "$TMP_DIR/rollback-listing" \
  || fail "expected the rollback backup to include the added checkout file"
if grep -Eq '^(\./)?checkout/\.gitkeep$' "$TMP_DIR/rollback-listing"; then
  fail "expected the rollback backup to exclude checkout/.gitkeep"
fi
env -i PATH="$PATH" CHECKOUT_DATA_SOURCE="$DATA/checkout" APP_DATA_TARGET="$DATA/app" \
  bash "$ROOT_DIR/backend/scripts/import_checkout_data.sh" >"$OUTPUT" 2>&1 \
  || fail "expected the upgrade import after rollback to succeed"
[ "$(cat "$DATA/app/only/result.md")" = old-version-edit ] \
  || fail "expected the import to copy the rewritten checkout file"
[ "$(cat "$DATA/app/only/added.md")" = added ] \
  || fail "expected the import to copy the new checkout file"
[ -f "$DATA/app/.checkout-data-imported" ] \
  || fail "expected the import to write the marker after rollback"

# Killing a --with-checkout restore during replacement keeps the flag in the
# marker so the retry can finish the checkout replacement too.
reset_backups
rm -rf "$DATA"
mkdir -p "$DATA/postgres" "$DATA/objects/bucket" "$DATA/app" "$DATA/checkout/only"
printf '15\n' >"$DATA/postgres/PG_VERSION"
printf 'A-object\n' >"$DATA/objects/bucket/file.bin"
printf 'archived-result\n' >"$DATA/checkout/only/result.md"
printf 'keep\n' >"$DATA/checkout/.gitkeep"
run backup || fail "expected the --with-checkout interruption backup to succeed"
co_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
co_name="${co_archive##*/}"
rm -rf "$DATA/checkout/only"
printf 'current\n' >"$DATA/checkout/current.md"

rm -rf "$TMP_DIR/wrap-co"
mkdir -p "$TMP_DIR/wrap-co"
co_flag="$TMP_DIR/co-signalled"
co_done="$TMP_DIR/co-done"
rm -f "$co_flag" "$co_done"
cat >"$TMP_DIR/wrap-co/mv" <<EOF
#!/bin/sh
case "\$1" in
  */objects/.restore/*)
    if [ ! -e "$co_flag" ]; then
      : >"$co_flag"
      kill -s KILL "\$PPID"
    fi
    ;;
esac
"$REAL_MV" "\$@"
status=\$?
: >"$co_done"
exit \$status
EOF
chmod +x "$TMP_DIR/wrap-co/mv"

if run_with_path "$TMP_DIR/wrap-co:$PATH" restore --with-checkout "$co_name"; then
  fail "expected the killed --with-checkout restore to fail"
fi
wait_for_file "$co_done"
for volume in postgres objects app; do
  [ "$(cat "$DATA/$volume/.restore-incomplete")" = "--with-checkout $co_name" ] \
    || fail "expected the $volume marker to carry --with-checkout"
done
if run check; then
  fail "expected check to refuse after the killed --with-checkout restore"
fi
grep -q -- "--with-checkout $co_name" "$OUTPUT" \
  || fail "expected the interrupted message to include --with-checkout"
run restore --with-checkout "$co_name" \
  || fail "expected the --with-checkout retry to succeed"
[ "$(cat "$DATA/checkout/only/result.md")" = archived-result ] \
  || fail "expected the --with-checkout retry to restore the archived checkout"
[ ! -e "$DATA/checkout/current.md" ] \
  || fail "expected the --with-checkout retry to clear the current checkout"
[ -f "$DATA/checkout/.gitkeep" ] \
  || fail "expected the --with-checkout retry to keep checkout/.gitkeep"
[ ! -e "$DATA/app/.checkout-data-imported" ] \
  || fail "expected the --with-checkout retry to leave the app volume unmarked"
for volume in postgres objects app; do
  [ ! -e "$DATA/$volume/.restore" ] \
    || fail "expected no .restore after the --with-checkout retry"
  [ ! -e "$DATA/$volume/.restore-incomplete" ] \
    || fail "expected no marker after the --with-checkout retry"
done
run check || fail "expected check after the --with-checkout retry to succeed"
reset_backups
run backup || fail "expected backup after the --with-checkout retry to succeed"

# --with-checkout keeps the checkout when the archive has no checkout/.
reset_backups
rm -rf "$DATA"
mkdir -p "$DATA/postgres" "$DATA/objects" "$DATA/app"
printf '15\n' >"$DATA/postgres/PG_VERSION"
printf 'A-object\n' >"$DATA/objects/file.bin"
run backup || fail "expected the no-checkout archive backup to succeed"
no_checkout_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
no_checkout_name="${no_checkout_archive##*/}"
mkdir -p "$DATA/checkout"
printf 'current\n' >"$DATA/checkout/current.md"
run restore --with-checkout "$no_checkout_name" \
  || fail "expected the no-checkout --with-checkout restore to succeed"
grep -Fq 'backup has no checkout/; backend/data stays as it is' "$OUTPUT" \
  || fail "expected the no-checkout --with-checkout message"
[ "$(cat "$DATA/checkout/current.md")" = current ] \
  || fail "expected the no-checkout restore to leave checkout unchanged"
[ ! -e "$DATA/app/.checkout-data-imported" ] \
  || fail "expected the no-checkout --with-checkout restore to leave app unmarked"

# The printed retry command works as pasted, including names with spaces and quotes.
for retry_mode in "" --with-checkout; do
  reset_backups
  seed_data
  mkdir -p "$DATA/checkout"
  printf 'archived\n' >"$DATA/checkout/result.md"
  run backup || fail "expected the spaced-name backup to succeed"
  mv "$BACKUPS"/skiplec-*.tar.gz "$BACKUPS/April's copy.tar.gz"
  mkdir -p "$TMP_DIR/wrap-fail-mv"
  printf '#!/bin/sh\ncase "$1" in */objects/.restore/*) exit 1 ;; esac\nexec "%s" "$@"\n' "$REAL_MV" \
    >"$TMP_DIR/wrap-fail-mv/mv"
  chmod +x "$TMP_DIR/wrap-fail-mv/mv"
  if run_with_path "$TMP_DIR/wrap-fail-mv:$PATH" restore ${retry_mode:+"$retry_mode"} "April's copy.tar.gz"; then
    fail "expected the failed move to interrupt the spaced-name restore"
  fi
  if run check; then
    fail "expected check to refuse after the spaced-name interruption"
  fi
  eval "set -- $(sed -n 's/.*run --rm restore //p' "$OUTPUT")"
  run restore "$@" || fail "expected the printed retry command to succeed"
  [ "$(cat "$DATA/objects/bucket/file.bin")" = object-bytes ] || fail "expected the printed retry to restore objects"
  run check || fail "expected check after the printed retry to pass"
  if run restore April copy.tar.gz; then
    fail "expected restore to reject more than one file name"
  fi
  grep -q 'one backup file name' "$OUTPUT" || fail "expected the extra argument message"
done

# A checkout archive needs $DATA_ROOT/checkout on disk before any change.
reset_backups
rm -rf "$DATA"
mkdir -p "$DATA/postgres" "$DATA/objects" "$DATA/app" "$DATA/checkout/only"
printf '15\n' >"$DATA/postgres/PG_VERSION"
printf 'checkout-only\n' >"$DATA/checkout/only/result.md"
printf 'keep\n' >"$DATA/checkout/.gitkeep"
run backup || fail "expected the missing-checkout archive backup to succeed"
missing_checkout_archive="$(ls "$BACKUPS"/skiplec-*.tar.gz)"
missing_checkout_name="${missing_checkout_archive##*/}"
rm -rf "$DATA/checkout"
cp -R "$DATA" "$TMP_DIR/missing-checkout-before"
if run restore --with-checkout "$missing_checkout_name"; then
  fail "expected --with-checkout without a checkout directory to fail"
fi
grep -q 'checkout' "$OUTPUT" || fail "expected the missing checkout directory message"
diff -r "$TMP_DIR/missing-checkout-before" "$DATA" >/dev/null \
  || fail "expected the missing checkout directory refusal to leave data unchanged"
run check || fail "expected check after the missing checkout refusal to pass"

echo "backup tests passed"
