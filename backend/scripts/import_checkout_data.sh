#!/usr/bin/env bash
# Copy local results left in an older checkout's backend/data into the app data volume once.
set -euo pipefail

SOURCE="${CHECKOUT_DATA_SOURCE:-/host/checkout-data}"
TARGET="${APP_DATA_TARGET:-/app/backend/data}"
MARKER=".checkout-data-imported"
PARTIAL_SUFFIX=".checkout-import-partial"

if [ -e "$TARGET/$MARKER" ] || [ ! -d "$SOURCE" ]; then
  exit 0
fi
# The development overlay binds the same checkout directory to both paths.
if [ -d "$TARGET" ] && [ "$SOURCE" -ef "$TARGET" ]; then
  exit 0
fi

mkdir -p "$TARGET"
# Remove partial files from a run that stopped before renaming them.
find "$TARGET" \( -type f -o -type l \) -name "*$PARTIAL_SUFFIX" -delete

copy_dir_metadata() {
  local mode
  mode="$(stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1")"
  chmod "$mode" "$2"
  touch -r "$1" "$2"
}

# List first: a failed find inside a process substitution would go unnoticed and still set the marker.
listing="$(mktemp -d)"
trap 'rm -rf "$listing"' EXIT
find "$SOURCE" -mindepth 1 -type d -print0 >"$listing/dirs"
find "$SOURCE" -mindepth 1 ! -type d -print0 >"$listing/files"

created_dirs_src=()
created_dirs_dst=()
while IFS= read -r -d '' src; do
  rel="${src#"$SOURCE"/}"
  dst="$TARGET/$rel"
  if [ ! -d "$dst" ]; then
    if [ -e "$dst" ] || [ -L "$dst" ]; then
      rm -f -- "$dst"
    fi
    mkdir -p -- "$dst"
    created_dirs_src+=("$src")
    created_dirs_dst+=("$dst")
  fi
done <"$listing/dirs"

# One shared short name keeps the temporary path under the 255-byte component
# limit for 250-byte note names; it lives in the target root so rename is atomic.
partial="$TARGET/$PARTIAL_SUFFIX"
while IFS= read -r -d '' src; do
  rel="${src#"$SOURCE"/}"
  if [ "${rel##*/}" = ".gitkeep" ]; then
    continue
  fi
  dst="$TARGET/$rel"
  if [ -d "$dst" ]; then
    rm -rf -- "$dst"
  fi
  mkdir -p "$(dirname "$dst")"
  rm -f -- "$partial"
  cp -P -p -- "$src" "$partial"
  mv -f -- "$partial" "$dst"
done <"$listing/files"

if ((${#created_dirs_src[@]})); then
  for index in "${!created_dirs_src[@]}"; do
    copy_dir_metadata "${created_dirs_src[$index]}" "${created_dirs_dst[$index]}"
  done
fi

: > "$TARGET/$MARKER"
