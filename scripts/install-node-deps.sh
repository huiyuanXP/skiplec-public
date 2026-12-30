#!/usr/bin/env bash

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

case "${1:-}" in
  build|release)
    PROJECTS=(root)
    if [[ -f "$ROOT_DIR/scripts/ci-internal.sh" ]]; then
      PROJECTS+=(site)
      [[ "$1" != release ]] || PROJECTS+=(infra)
    fi
    ;;
  *)
    echo "Usage: scripts/install-node-deps.sh [build|release]" >&2
    exit 2
    ;;
esac

LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/skiplec-node-install.XXXXXX")"
PIDS=()

cleanup() {
  local exit_code=$? pid
  trap - EXIT INT TERM
  set +u
  for pid in "${PIDS[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
  # Wait by pid: a bare `wait` can spin forever in bash 5.3, see ci-local.sh.
  for pid in "${PIDS[@]}"; do wait "$pid" 2>/dev/null || true; done
  rm -rf "$LOG_DIR"
  exit "$exit_code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for project in "${PROJECTS[@]}"; do
  if [[ "$project" == "root" ]]; then
    project_dir="$ROOT_DIR"
  else
    project_dir="$ROOT_DIR/$project"
  fi
  if [[ ! -f "$project_dir/package-lock.json" ]]; then
    echo "missing dependency lock: $project_dir/package-lock.json" >&2
    exit 1
  fi
  (
    cd "$project_dir"
    SKIPLEC_NODE_INSTALL_PROJECT="$project" npm ci
  ) >"$LOG_DIR/$project.log" 2>&1 &
  PIDS+=("$!")
done

exit_code=0
for index in "${!PIDS[@]}"; do
  project="${PROJECTS[$index]}"
  if wait "${PIDS[$index]}"; then
    printf '[node-install/%s] PASS\n' "$project"
    tail -n 20 "$LOG_DIR/$project.log" | sed "s/^/[node-install\/$project] /"
  else
    printf '[node-install/%s] FAIL\n' "$project" >&2
    sed "s/^/[node-install\/$project] /" "$LOG_DIR/$project.log" >&2
    exit_code=1
  fi
done
PIDS=()
exit "$exit_code"
