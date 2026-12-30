#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCANNER="$ROOT_DIR/scripts/check-tracked-secrets.sh"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

git -C "$TMP_DIR" init -q
printf 'safe\n' >"$TMP_DIR/README.md"
git -C "$TMP_DIR" add README.md
SECRET_SCAN_ROOT="$TMP_DIR" "$SCANNER"

printf 'TOKEN=placeholder\n' >"$TMP_DIR/.env.production"
git -C "$TMP_DIR" add .env.production
if output="$(SECRET_SCAN_ROOT="$TMP_DIR" "$SCANNER" 2>&1)" || [[ "$output" != ".env.production:1: filename" ]]; then
  echo "tracked environment files must fail the secret scan with a filename finding" >&2
  exit 1
fi
rm "$TMP_DIR/.env.production"

{
  printf 'safe\n'
  printf '%s%s\n' '-----BEGIN ' 'RSA PRIVATE KEY-----'
  printf 'prefix A%s%016d suffix\n' KIA 0
  printf 'gh%s%030d\n' p_ 0
  printf 'github_%s%030d\n' pat_ 0
} >"$TMP_DIR/fixture:sample.txt"
git -C "$TMP_DIR" add fixture:sample.txt

if output="$(SECRET_SCAN_ROOT="$TMP_DIR" "$SCANNER" 2>&1)"; then
  echo "tracked secret material must fail the secret scan" >&2
  exit 1
fi

expected='fixture:sample.txt:2: private-key
fixture:sample.txt:3: aws-key
fixture:sample.txt:4: github-token
fixture:sample.txt:5: github-token'
if [[ "$output" != "$expected" ]]; then
  echo "scanner must report only the path, line number and type of each finding" >&2
  exit 1
fi

echo "secret scan tests passed"
