#!/usr/bin/env bash
# Local CI entrypoint for any worktree: install npm dependencies when their
# lockfile changed, then run scripts/ci.sh stages and print one summary.
#
# Usage: scripts/ci-local.sh [stage ...]   (default: contracts frontend build backend)
# Run scenarios separately with WORKBENCH_SCENARIOS="toolbar passage" WORKBENCH_REPEAT=2.
# Use scripts/ci.sh --help for the stages available in this checkout.
# The backend stage runs in its own test stack
# and leaves skiplec-local as it is, because a worktree lacks its deploy/.env and
# port overrides; SKIPLEC_RESTORE_LOCAL_AFTER_TESTS=true restores it.

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="${CI_LOCAL_LOG_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/skiplec-ci-local.XXXXXX")}"
STAGES=("$@")
[[ ${#STAGES[@]} -eq 0 ]] && STAGES=(contracts frontend build backend)

# Node 25+ enables a built-in localStorage that replaces jsdom's and breaks every
# test touching storage; older versions, such as Node 24 in hosted CI, leave it off.
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if (( node_major >= 25 )) && [[ " ${NODE_OPTIONS:-} " != *" --no-experimental-webstorage "* ]]; then
  export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--no-experimental-webstorage"
fi

# This machine runs contracts, build, lint and typecheck beside the tests. One
# vitest worker per core then pushes jsdom tests past their timeout.
export VITEST_MIN_THREADS="${VITEST_MIN_THREADS:-1}"
export VITEST_MAX_THREADS="${VITEST_MAX_THREADS:-4}"

# npm's download cache (~/.npm) is shared by every worktree; node_modules is
# restored from it with `npm ci` whenever package-lock.json changes.
sync_deps() {
  local dir="$1" lock stamp want
  lock="$ROOT_DIR/$dir/package-lock.json"
  [[ -f "$lock" ]] || return 0
  stamp="$ROOT_DIR/$dir/node_modules/.ci-lock-hash"
  want="$(shasum -a 256 "$lock" | cut -d' ' -f1)"
  if [[ -d "$ROOT_DIR/$dir/node_modules" && "$(cat "$stamp" 2>/dev/null)" == "$want" ]]; then
    return 0
  fi
  echo "[deps] npm ci in ${dir:-.}"
  (cd "$ROOT_DIR/$dir" && npm ci --no-audit --no-fund --prefer-offline >"$LOG_DIR/deps-${dir//\//_}.log" 2>&1) || {
    echo "[deps] npm ci failed in ${dir:-.}; see $LOG_DIR"
    exit 1
  }
  echo "$want" >"$stamp"
}

for dir in . site agents infra; do sync_deps "$dir"; done

pids=()
stages=()

start_stage() {
  local stage="$1"
  "$ROOT_DIR/scripts/ci.sh" "$stage" >"$LOG_DIR/$stage.log" 2>&1 &
  pids+=("$!")
  stages+=("$stage")
}

# Each ci.sh removes its own containers and images before it exits.
terminate_stages() {
  local running pid
  trap '' INT TERM HUP
  running="$(jobs -pr)"
  [[ -z "$running" ]] || kill $running
  # Wait by pid: when the signal reaches the stages too, bash 5.3 can list a
  # reaped one as running, and a bare `wait` then retries it forever.
  for pid in $running; do wait "$pid"; done
  exit "$1"
}

wait_stage() {
  local index="$1" stage="${stages[$1]}" code
  wait "${pids[$index]}"
  code=$?
  echo "$stage $code" >>"$LOG_DIR/results"
}

trap 'terminate_stages 130' INT
trap 'terminate_stages 143' TERM
trap 'terminate_stages 129' HUP

# backend runs after the others, so its workers and vitest's do not compete for cores.
backend=false
for stage in "${STAGES[@]}"; do
  if [[ "$stage" == backend ]]; then backend=true; else start_stage "$stage"; fi
done
index=0
while (( index < ${#pids[@]} )); do
  wait_stage "$index"
  index=$((index + 1))
done
if [[ "$backend" == true ]]; then
  # Scoped to this stage: the contracts stage tests ci.sh's own restore default.
  SKIPLEC_RESTORE_LOCAL_AFTER_TESTS="${SKIPLEC_RESTORE_LOCAL_AFTER_TESTS:-false}" start_stage backend
  wait_stage "$(( ${#pids[@]} - 1 ))"
fi

status=0
echo "---- ci-local summary (logs: $LOG_DIR) ----"
while read -r stage code; do
  [[ "$code" == 0 ]] && echo "PASS $stage" || { echo "FAIL $stage (exit $code)"; status=1; }
done <"$LOG_DIR/results"
exit "$status"
