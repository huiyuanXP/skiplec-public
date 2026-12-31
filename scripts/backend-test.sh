#!/usr/bin/env bash
# Run backend pytest, or the --types check, in the checkout's own throwaway stack (database, Redis, object storage).
#   scripts/backend-test.sh [pytest args...]       no paths or a directory: parallel; only test files: one process
#   scripts/backend-test.sh --types                backend type check (mypy) in the test image, without the database
# Paths are relative to backend/. Waits for a machine-wide memory slot, builds the test image only when its dependencies
# changed, and removes the stack's containers, network and volumes on every exit, including after an interrupted run.
#
# Sourced by ci.sh for the image, the stack name and the cleanup.

# shellcheck source=heavy.sh
source "$(dirname "${BASH_SOURCE[0]}")/heavy.sh"

cores="$(getconf _NPROCESSORS_ONLN)"
BACKEND_TEST_WORKERS="${BACKEND_TEST_WORKERS:-$((cores < 6 ? cores : 6))}"
BACKEND_PARALLEL_ARGS=(-n "$BACKEND_TEST_WORKERS" --dist loadfile)
BACKEND_PARALLEL_PEAK_MB=4000  # measured 3.5-3.7 GB with six workers, 1.35 GB with one
BACKEND_STAGE_PEAK_MB=6500  # ci.sh backend: the parallel run beside mypy, Ruff and the smaller checks
BACKEND_SERIAL_PEAK_MB=2000
# Marks the stacks this script owns; other Compose projects may also carry a -pid name.
BACKEND_TEST_LABEL=skiplec.backend-test
BACKEND_TEST_COMPOSE=deploy/docker-compose.test.yml

# Backend source is bind-mounted, so the image depends only on these files. Checkouts with equal dependencies share a tag.
backend_test_image() {
  local files
  files="$(git -C "$1" ls-files -co --exclude-standard -- \
    agents deploy/Dockerfile.backend .dockerignore 'backend/requirements*.txt')" && [[ -n "$files" ]] ||
    { echo "Cannot list the image's dependency files in $1" >&2; return 1; }
  echo "skiplec-ci:backend-test-$(cd "$1" && LC_ALL=C sort <<<"$files" |
    while IFS= read -r file; do [[ ! -f "$file" ]] || shasum -a 256 "$file"; done | shasum -a 256 | cut -c1-12)"
}

# The stack name ends in its owner's pid, so a later run recognises what a killed one left behind.
backend_test_project() {
  local name
  name="$(basename "$1" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n' '-')"
  echo "${SKIPLEC_TEST_PROJECT:-skiplec-test-$name}-pid$$"
}

backend_test_compose() {
  local root="$1" project="$2" image="$3"
  shift 3
  docker compose --project-name "$project" -f "$root/$BACKEND_TEST_COMPOSE" \
    -f <(printf 'services: {backend-test: {image: "%s"}}\nnetworks: {default: {labels: {%s: "true"}}}\n' \
      "$image" "$BACKEND_TEST_LABEL") "$@"
}

# Remove everything labelled with the project. Works whether or not its checkout still exists.
remove_backend_test_stack() {
  local label="label=com.docker.compose.project=$1" ids
  ids="$(docker ps -aq --filter "$label")" && { [[ -z "$ids" ]] || docker rm -fv $ids >/dev/null; } || return
  ids="$(docker network ls -q --filter "$label")" && { [[ -z "$ids" ]] || docker network rm $ids >/dev/null; } || return
  ids="$(docker volume ls -q --filter "$label")" && { [[ -z "$ids" ]] || docker volume rm $ids >/dev/null; }
}

remove_abandoned_backend_test_stacks() {
  local project
  while IFS= read -r project; do
    [[ "$project" =~ ^skiplec-.*-pid([0-9]+)$ ]] || continue
    kill -0 "${BASH_REMATCH[1]}" 2>/dev/null || remove_backend_test_stack "$project"
  done < <(docker network ls --filter "label=$BACKEND_TEST_LABEL" \
    --format '{{.Label "com.docker.compose.project"}}' | sort -u)
}

# One process suffices for a few files; a directory or the whole suite is worth the workers' start-up.
only_test_files() {
  local arg path files=0
  for arg in "$@"; do
    path="backend/${arg%%::*}"
    [[ ! -d "$path" || "$arg" == -* ]] || return 1
    [[ ! -f "$path" ]] || files=$((files + 1))
  done
  (( files > 0 ))
}

run_backend_tests() {
  local root project image peak="$BACKEND_SERIAL_PEAK_MB" child status
  local -a args=("${@#backend/}") command=(pytest) compose_opts=()
  if [[ "${1-}" == --types ]]; then
    if (( $# > 1 )); then
      echo "usage: scripts/backend-test.sh [--types | pytest args...]" >&2
      return 2
    fi
    command=(python scripts/check_mypy_baseline.py)
    compose_opts=(--no-deps --entrypoint "")
    args=()
  fi
  root="$(git rev-parse --show-toplevel)" && cd "$root" || return
  project="$(backend_test_project "$root")"
  image="$(backend_test_image "$root")" || return
  # A checkout whose tests share one database runs them in one process.
  if [[ "${command[0]}" == pytest ]] && ! only_test_files "${args[@]}" &&
    grep -q isolate_worker backend/tests/conftest.py; then
    peak="$BACKEND_PARALLEL_PEAK_MB"
    args=("${BACKEND_PARALLEL_ARGS[@]}" "${args[@]}")
  fi
  docker image inspect "$image" >/dev/null 2>&1 ||
    backend_test_compose "$root" "$project" "$image" build backend-test || return

  acquire_slot BACKEND "$peak"
  remove_abandoned_backend_test_stacks
  trap "remove_backend_test_stack '$project'" EXIT  # expanded now: the trap outlives this function
  trap 'kill "$child" 2>/dev/null; wait "$child"; exit 130' INT
  trap 'kill "$child" 2>/dev/null; wait "$child"; exit 143' TERM HUP
  {
    docker() { exec docker "$@"; }  # makes $! the Docker client itself, so the traps above stop it
    backend_test_compose "$root" "$project" "$image" run --rm -T "${compose_opts[@]}" \
      backend-test "${command[@]}" "${args[@]}"
  } </dev/null &
  child="$!"
  wait "$child"; status="$?"
  return "$status"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -o pipefail  # without -u: bash 3.2 rejects an empty "${args[@]}" under it
  run_backend_tests "$@"
fi
