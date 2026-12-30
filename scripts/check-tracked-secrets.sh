#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="${SECRET_SCAN_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$ROOT_DIR"

status=0
shopt -s nocasematch
while IFS= read -r -d '' path; do
  [[ -e "$path" ]] || continue
  case "$path" in
    *.env.example) continue ;;
    *.env|*.env.*|*.env/*|*.pem)
      printf '%s:1: filename\n' "$path" >&2
      status=1
      ;;
  esac
done < <(git ls-files -z)

scan_pattern() {
  local kind="$1" pattern="$2" path line result
  # NUL separates path and line number even when a filename contains colons.
  if git grep --no-color -I -n -z -E -e "$pattern" -- . |
    while IFS= read -r -d '' path && IFS= read -r -d '' line && IFS= read -r _; do
      printf '%s:%s: %s\n' "$path" "$line" "$kind" >&2
    done
  then
    status=1
  else
    result=$?
    [[ "$result" == 1 ]] || exit "$result"
  fi
}

scan_pattern private-key '-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----'
scan_pattern aws-key 'A(KIA|SIA)[A-Z0-9]{16}'
scan_pattern github-token 'gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}'

exit "$status"
