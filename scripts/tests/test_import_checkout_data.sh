#!/usr/bin/env bash
# import_checkout_data.sh copies an old checkout's backend/data into the data volume once.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT_DIR/backend/scripts/import_checkout_data.sh"

umask 077
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

SOURCE="$TMP_DIR/source"
TARGET="$TMP_DIR/target"
OUTPUT="$TMP_DIR/output"
MARKER=".checkout-data-imported"

run() {
  env -i PATH="$PATH" CHECKOUT_DATA_SOURCE="$SOURCE" APP_DATA_TARGET="$TARGET" \
    bash "$SCRIPT" "$@" >"$OUTPUT" 2>&1
}

fail() {
  echo "$1" >&2
  cat "$OUTPUT" >&2
  exit 1
}

mode_of() {
  stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"
}

mtime_of() {
  stat -c '%Y' "$1" 2>/dev/null || stat -f '%m' "$1"
}

# Build a file name of exactly the requested byte length including ".md",
# using three-byte characters.
make_name() {
  local total="$1"
  local chars=$(((total - 3) / 3))
  local extra=$(((total - 3) % 3))
  local name=""
  local index
  for ((index = 0; index < chars; index++)); do
    name+="注"
  done
  for ((index = 0; index < extra; index++)); do
    name+="x"
  done
  printf '%s.md' "$name"
}

reset_source() {
  rm -rf "$SOURCE"
  mkdir -p "$SOURCE"
}

reset_target() {
  rm -rf "$TARGET"
  mkdir -p "$TARGET"
}

reset_source
reset_target
printf 'keep\n' >"$SOURCE/.gitkeep"
mkdir -p "$SOURCE/users/learner/tasks/task-1/sub"
printf 'note\n' >"$SOURCE/users/learner/tasks/task-1/note.md"
printf 'object\n' >"$SOURCE/users/learner/tasks/task-1/sub/file.bin"
printf 'nested-keep\n' >"$SOURCE/users/learner/tasks/task-1/.gitkeep"
chmod 600 "$SOURCE/users/learner/tasks/task-1/note.md" "$SOURCE/users/learner/tasks/task-1/sub/file.bin"
chmod 700 "$SOURCE/users/learner/tasks/task-1" "$SOURCE/users/learner/tasks/task-1/sub"
touch -t 202401020304.05 "$SOURCE/users/learner/tasks/task-1/note.md" \
  "$SOURCE/users/learner/tasks/task-1/sub/file.bin" "$SOURCE/users/learner/tasks/task-1/sub"
cp -R "$SOURCE" "$TMP_DIR/source-before"

run || fail "expected the first import to succeed"
[ -f "$TARGET/$MARKER" ] || fail "expected the first import to write the marker"
[ "$(cat "$TARGET/users/learner/tasks/task-1/note.md")" = note ] \
  || fail "expected the note to be copied"
[ "$(cat "$TARGET/users/learner/tasks/task-1/sub/file.bin")" = object ] \
  || fail "expected nested files to be copied"
if [ -e "$TARGET/.gitkeep" ] || [ -e "$TARGET/users/learner/tasks/task-1/.gitkeep" ]; then
  fail "expected .gitkeep files to be skipped"
fi
[ "$(mode_of "$TARGET/users/learner/tasks/task-1/note.md")" = 600 ] \
  || fail "expected file permissions to be preserved"
[ "$(mode_of "$TARGET/users/learner/tasks/task-1/sub")" = 700 ] \
  || fail "expected directory permissions to be preserved"
[ "$(mtime_of "$TARGET/users/learner/tasks/task-1/note.md")" = "$(mtime_of "$SOURCE/users/learner/tasks/task-1/note.md")" ] \
  || fail "expected file times to be preserved"
[ "$(mtime_of "$TARGET/users/learner/tasks/task-1/sub")" = "$(mtime_of "$SOURCE/users/learner/tasks/task-1/sub")" ] \
  || fail "expected directory times to be preserved"
diff -r "$TMP_DIR/source-before" "$SOURCE" >/dev/null \
  || fail "expected the source directory to stay untouched"

# Checkout files replace same-named files; target-only files and existing
# directory permissions stay.
reset_source
reset_target
mkdir -p "$SOURCE/users" "$TARGET/users"
mkdir -p "$SOURCE/dir" "$TARGET/dir"
printf 'from-source\n' >"$SOURCE/users/shared.md"
printf 'src-existing\n' >"$SOURCE/dir/existing.md"
printf 'fresh\n' >"$SOURCE/dir/fresh.md"
printf 'old-target\n' >"$TARGET/users/shared.md"
printf 'old-target-nested\n' >"$TARGET/dir/existing.md"
printf 'target-only\n' >"$TARGET/extra.txt"
chmod 700 "$SOURCE/dir"
chmod 755 "$TARGET/dir"

run || fail "expected import into a populated target to succeed"
[ "$(cat "$TARGET/users/shared.md")" = from-source ] \
  || fail "expected the checkout file to replace the same-named target file"
[ "$(cat "$TARGET/dir/existing.md")" = src-existing ] \
  || fail "expected the checkout nested file to replace the same-named target file"
[ "$(cat "$TARGET/dir/fresh.md")" = fresh ] || fail "expected a missing file to be copied"
[ "$(cat "$TARGET/extra.txt")" = target-only ] || fail "expected an unrelated target file to stay"
[ "$(mode_of "$TARGET/dir")" = 755 ] || fail "expected an existing directory mode to stay"

# Once marked, later runs do not import again.
printf 'added-later\n' >"$SOURCE/users/added-later.md"
rm -f "$TARGET/dir/fresh.md"
run || fail "expected a marked target to exit successfully"
[ ! -e "$TARGET/users/added-later.md" ] \
  || fail "expected a marked target to ignore new source files"
[ ! -e "$TARGET/dir/fresh.md" ] \
  || fail "expected a marked target to leave deleted files deleted"

# An unwritable target fails without the marker and imports on the next run.
reset_source
reset_target
printf 'blocked\n' >"$SOURCE/blocked.txt"
chmod 500 "$TARGET"
if run; then
  chmod 700 "$TARGET"
  fail "expected an unwritable target to fail"
fi
chmod 700 "$TARGET"
[ ! -e "$TARGET/$MARKER" ] || fail "expected a failed copy not to write the marker"
[ ! -e "$TARGET/blocked.txt" ] || fail "expected a failed copy to leave the file out"
run || fail "expected the retry after fixing the target to succeed"
[ "$(cat "$TARGET/blocked.txt")" = blocked ] || fail "expected the retry to copy the file"
[ -f "$TARGET/$MARKER" ] || fail "expected the retry to write the marker"

# An unreadable source file fails without the marker and imports on the next run.
reset_source
reset_target
printf 'secret\n' >"$SOURCE/secret.bin"
chmod 000 "$SOURCE/secret.bin"
if run; then
  chmod 600 "$SOURCE/secret.bin"
  fail "expected an unreadable source file to fail the copy"
fi
chmod 600 "$SOURCE/secret.bin"
[ ! -e "$TARGET/$MARKER" ] || fail "expected an unreadable source not to write the marker"
[ ! -e "$TARGET/secret.bin" ] || fail "expected an unreadable source not to copy the file"
run || fail "expected the retry after making the source readable to succeed"
[ "$(cat "$TARGET/secret.bin")" = secret ] || fail "expected the retry to copy the readable file"
[ -f "$TARGET/$MARKER" ] || fail "expected the retry to write the marker"

# Partial files left by an interrupted run are removed before copying.
reset_source
reset_target
printf 'ok\n' >"$SOURCE/ok.txt"
mkdir -p "$TARGET/nested"
printf 'partial\n' >"$TARGET/.ok.txt.checkout-import-partial"
printf 'partial\n' >"$TARGET/nested/.old.checkout-import-partial"
ln -s /nonexistent "$TARGET/nested/.link.checkout-import-partial"
run || fail "expected the copy to clean up partial files"
if [ -n "$(find "$TARGET" -name '*.checkout-import-partial' -print -quit)" ]; then
  fail "expected no partial file left in the target"
fi
[ "$(cat "$TARGET/ok.txt")" = ok ] || fail "expected the copy to finish after cleanup"

# File names up to the 250-byte application limit import with a short temporary name.
reset_source
reset_target
for size in 230 231 250; do
  name="$(make_name "$size")"
  bytes="$(printf '%s' "$name" | wc -c | tr -d '[:space:]')"
  [ "$bytes" = "$size" ] || fail "expected the generated name to be $size bytes, got $bytes"
  printf 'content-%s\n' "$size" >"$SOURCE/$name"
done
run || fail "expected long file names to import"
for size in 230 231 250; do
  name="$(make_name "$size")"
  [ "$(cat "$TARGET/$name")" = "content-$size" ] \
    || fail "expected the $size-byte name to keep its name and content"
done
[ -f "$TARGET/$MARKER" ] || fail "expected the long-name import to write the marker"

# A long-name import interrupted by an unreadable source file retries cleanly.
reset_source
reset_target
long_name="$(make_name 250)"
printf 'long-content\n' >"$SOURCE/$long_name"
printf 'blocked\n' >"$SOURCE/blocked.bin"
chmod 000 "$SOURCE/blocked.bin"
if run; then
  chmod 600 "$SOURCE/blocked.bin"
  fail "expected the unreadable file to fail the long-name import"
fi
chmod 600 "$SOURCE/blocked.bin"
[ ! -e "$TARGET/$MARKER" ] \
  || fail "expected the interrupted long-name import not to write the marker"
run || fail "expected the retry after fixing the source to succeed"
[ "$(cat "$TARGET/$long_name")" = long-content ] \
  || fail "expected the retry to import the long filename"
[ "$(cat "$TARGET/blocked.bin")" = blocked ] || fail "expected the retry to import the fixed file"
if [ -n "$(find "$TARGET" -name '*.checkout-import-partial' -print -quit)" ]; then
  fail "expected no partial file after the long-name retry"
fi
[ -f "$TARGET/$MARKER" ] || fail "expected the long-name retry to write the marker"

# Conflicting file and directory types are replaced by the checkout entry.
reset_source
reset_target
mkdir -p "$SOURCE/dir-from-file"
printf 'inside\n' >"$SOURCE/dir-from-file/inside.md"
printf 'as-file\n' >"$SOURCE/file-from-dir"
printf 'old-file\n' >"$TARGET/dir-from-file"
mkdir -p "$TARGET/file-from-dir"
printf 'old-dir-content\n' >"$TARGET/file-from-dir/old.txt"
run || fail "expected the import to replace conflicting file and directory types"
[ -d "$TARGET/dir-from-file" ] || fail "expected a target file to become a directory"
[ "$(cat "$TARGET/dir-from-file/inside.md")" = inside ] \
  || fail "expected the new directory to contain the source file"
[ -f "$TARGET/file-from-dir" ] || fail "expected a target directory to become a file"
[ "$(cat "$TARGET/file-from-dir")" = as-file ] \
  || fail "expected the replaced directory to hold the source file"
[ ! -e "$TARGET/file-from-dir/old.txt" ] \
  || fail "expected the replaced directory content to be gone"

# Source and target being the same directory exits without marking.
SAME="$TMP_DIR/same"
mkdir -p "$SAME"
printf 'same\n' >"$SAME/keep.txt"
env -i PATH="$PATH" CHECKOUT_DATA_SOURCE="$SAME" APP_DATA_TARGET="$SAME" \
  bash "$SCRIPT" >"$OUTPUT" 2>&1 || fail "expected the same-directory case to succeed"
[ ! -e "$SAME/$MARKER" ] || fail "expected the same-directory case not to write the marker"
[ "$(cat "$SAME/keep.txt")" = same ] || fail "expected the same directory to stay unchanged"

echo "checkout data import tests passed"
