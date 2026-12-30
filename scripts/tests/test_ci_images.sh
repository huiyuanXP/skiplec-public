#!/usr/bin/env bash
# Contract of ci.sh's container images: concurrent checkouts build, smoke and
# clean only their own tags, and an interrupted run removes what it created.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP_DIR="$(mktemp -d)"
CHILD_PGID=""
cleanup() {
  if [[ -n "$CHILD_PGID" ]]; then
    kill -KILL -- "-$CHILD_PGID" 2>/dev/null || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT
export SKIPLEC_RESTORE_LOCAL_AFTER_TESTS=false DOCKER_BUILD_RETRY_DELAY=0

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

mkdir -p "$TMP_DIR/bin"
cat >"$TMP_DIR/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -uo pipefail
trap '' INT
state="${FAKE_DOCKER_DIR:?}"
images="$state/images"
containers="$state/containers"
mkdir -p "$images" "$containers"

case "${1:-}" in
  buildx)
    shift
    [[ "${1:-}" == "build" ]] || { echo "fake docker: unsupported buildx $*" >&2; exit 2; }
    shift
    tag="" context=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        -t|--tag) tag="$2"; shift 2 ;;
        -f|--file|--platform) shift 2 ;;
        --load|-*) shift ;;
        *) context="$1"; shift ;;
      esac
    done
    [[ -n "$tag" && -f "$context/marker" ]] ||
      { echo "fake docker: bad build tag=$tag context=$context" >&2; exit 2; }
    if [[ -n "${FAKE_DOCKER_BUILD_INTERRUPT:-}" && ! -e "$FAKE_DOCKER_BUILD_INTERRUPT" ]]; then
      mkdir -p "$FAKE_DOCKER_BUILD_INTERRUPT.ready"
      : >"$FAKE_DOCKER_BUILD_INTERRUPT.ready/$$.$RANDOM"
      while [[ ! -e "$FAKE_DOCKER_BUILD_INTERRUPT" ]]; do sleep 0.5; done
      exit 1
    fi
    tmp="$images/.build.$$.$RANDOM"
    cat "$context/marker" >"$tmp"
    mv "$tmp" "$images/$tag"
    if [[ -n "${FAKE_DOCKER_BARRIER_DIR:-}" ]]; then
      : >"$FAKE_DOCKER_BARRIER_DIR/built.$$.$RANDOM"
      deadline=$((SECONDS + ${FAKE_DOCKER_BARRIER_TIMEOUT:-10}))
      while :; do
        count="$(find "$FAKE_DOCKER_BARRIER_DIR" -type f -name 'built.*' | wc -l | tr -d ' ')"
        (( count >= ${FAKE_DOCKER_BARRIER_COUNT:-2} )) && break
        (( SECONDS < deadline )) || { echo "fake docker: barrier timeout" >&2; exit 124; }
        sleep 0.1
      done
    fi
    ;;
  image)
    shift
    case "${1:-}" in
      inspect)
        shift
        format=""
        while [[ $# -gt 1 ]]; do
          case "$1" in
            --format|-f) format="$2"; shift 2 ;;
            *) shift ;;
          esac
        done
        tag="$1"
        [[ -f "$images/$tag" ]] || { echo "fake docker: no such image $tag" >&2; exit 1; }
        if [[ "$format" == *"{{.Architecture}}"* ]]; then
          echo amd64
        else
          out="${format//'{{index .RepoTags 0}}'/$tag}"
          out="${out//'{{.Size}}'/123}"
          out="${out//'{{len .RootFS.Layers}}'/2}"
          printf '%s\n' "$out"
        fi
        ;;
      ls)
        shift
        if [[ -n "${FAKE_DOCKER_LS_FAILS_TWICE:-}" && ! -e "$state/ls-failed-2" ]]; then
          [[ ! -e "$state/ls-failed-1" ]] || : >"$state/ls-failed-2"
          : >"$state/ls-failed-1"
          echo "Error response from daemon: content digest not found" >&2
          exit 1
        fi
        repo=""
        while [[ $# -gt 0 ]]; do
          case "$1" in
            --format|-f) shift 2 ;;
            *) repo="$1"; shift ;;
          esac
        done
        for file in "$images"/*; do
          [[ -e "$file" ]] || continue
          name="$(basename "$file")"
          [[ -z "$repo" || "$name" == "$repo:"* ]] || continue
          printf '%s\n' "$name"
        done
        ;;
      rm|remove)
        shift
        if [[ -n "${FAKE_DOCKER_RM_READY:-}" ]]; then
          : >"$FAKE_DOCKER_RM_READY"
          sleep 0.5
        fi
        status=0
        for tag in "$@"; do
          [[ "$tag" == -* ]] && continue
          if [[ -f "$images/$tag" ]]; then
            rm -f "$images/$tag"
          else
            echo "fake docker: no such image $tag" >&2
            status=1
          fi
        done
        exit "$status"
        ;;
      *)
        echo "fake docker: unsupported image command $*" >&2
        exit 2
        ;;
    esac
    ;;
  ps)
    for file in "$containers"/*; do
      [[ -e "$file" ]] || continue
      printf '%s %s\n' "$(basename "$file")" "$(cat "$file")"
    done
    ;;
  rm)
    shift
    status=0
    for arg in "$@"; do
      [[ "$arg" == -* ]] && continue
      if [[ -f "$containers/$arg" ]]; then
        rm -f "$containers/$arg"
      else
        echo "fake docker: no such container $arg" >&2
        status=1
      fi
    done
    exit "$status"
    ;;
  run)
    shift
    tag="" rm_after=false
    for arg in "$@"; do
      case "$arg" in
        --rm) rm_after=true ;;
        *) [[ -f "$images/$arg" ]] && tag="$arg" ;;
      esac
    done
    [[ -n "$tag" ]] || { echo "fake docker: run without a known image: $*" >&2; exit 2; }
    id="container.$$.$RANDOM"
    printf '%s\n' "$tag" >"$containers/$id"
    if [[ -n "${FAKE_DOCKER_RUN_EXIT:-}" ]]; then
      [[ "$rm_after" != true ]] || rm -f "$containers/$id"
      exit "$FAKE_DOCKER_RUN_EXIT"
    fi
    if [[ -n "${FAKE_DOCKER_RUN_LATE:-}" ]]; then
      trap '(sleep 0.4; printf "%s\n" "$tag" >"$containers/late") & exit 143' TERM
    fi
    if [[ -n "${FAKE_DOCKER_RUN_READY:-}" ]]; then
      : >"$FAKE_DOCKER_RUN_READY"
    fi
    if [[ -n "${FAKE_DOCKER_RUN_HOLD:-}" ]]; then
      while :; do sleep 0.1; done
    fi
    cat "$images/$tag"
    [[ "$rm_after" != true ]] || rm -f "$containers/$id"
    ;;
  *)
    echo "fake docker: unsupported command $*" >&2
    exit 2
    ;;
esac
STUB
chmod +x "$TMP_DIR/bin/docker"

make_checkout() {
  local dir="$1" marker="$2"
  mkdir -p "$dir/scripts"
  cp "$ROOT_DIR/scripts/ci.sh" "$ROOT_DIR/scripts/backend-test.sh" \
    "$ROOT_DIR/scripts/heavy.sh" "$ROOT_DIR/scripts/ci-local.sh" "$dir/scripts/"
  chmod +x "$dir/scripts/ci.sh" "$dir/scripts/ci-local.sh" \
    "$dir/scripts/backend-test.sh" "$dir/scripts/heavy.sh"
  printf '%s\n' "$marker" >"$dir/marker"
  printf '#!/bin/sh\nexec docker run --rm "$1"\n' >"$dir/scripts/smoke-frontend-image.sh"
  chmod +x "$dir/scripts/smoke-frontend-image.sh"
}

wait_for_exit() {
  local pid="$1" timeout="$2" waited=0 status=0
  while kill -0 "$pid" 2>/dev/null; do
    if (( waited >= timeout * 10 )); then
      kill -KILL "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 124
    fi
    sleep 0.1
    waited=$((waited + 1))
  done
  wait "$pid" || status=$?
  return "$status"
}

# Two checkouts build the same target at the same time: each smoke must read
# the marker of its own build context, and foreign tags stay in the library.
state="$TMP_DIR/concurrent"
mkdir -p "$state/images" "$state/containers" "$state/barrier"
printf 'existing-frontend\n' >"$state/images/skiplec-ci:frontend"
printf 'existing-backend-test\n' >"$state/images/skiplec-ci:backend-test"
make_checkout "$TMP_DIR/checkout-a" A
make_checkout "$TMP_DIR/checkout-b" B
launch_concurrent() {
  local checkout="$1" out="$2"
  (
    cd "$checkout"
    PATH="$TMP_DIR/bin:$PATH" FAKE_DOCKER_DIR="$state" \
      FAKE_DOCKER_BARRIER_DIR="$state/barrier" FAKE_DOCKER_BARRIER_COUNT=2 \
      bash scripts/ci.sh container-frontend
  ) >"$out" 2>&1 &
  launched_pid="$!"
}
launch_concurrent "$TMP_DIR/checkout-a" "$TMP_DIR/a.out"
pid_a="$launched_pid"
launch_concurrent "$TMP_DIR/checkout-b" "$TMP_DIR/b.out"
pid_b="$launched_pid"
status_a=0; wait "$pid_a" || status_a=$?
status_b=0; wait "$pid_b" || status_b=$?
[[ "$status_a" -eq 0 ]] || fail "checkout A exited $status_a: $(cat "$TMP_DIR/a.out")"
[[ "$status_b" -eq 0 ]] || fail "checkout B exited $status_b: $(cat "$TMP_DIR/b.out")"
grep -Fxq A "$TMP_DIR/a.out" || fail "checkout A did not smoke its own marker A: $(cat "$TMP_DIR/a.out")"
grep -Fxq B "$TMP_DIR/b.out" || fail "checkout B did not smoke its own marker B: $(cat "$TMP_DIR/b.out")"
if grep -Fxq B "$TMP_DIR/a.out" || grep -Fxq A "$TMP_DIR/b.out"; then
  fail "concurrent checkouts smoked each other's image (A: $(cat "$TMP_DIR/a.out") B: $(cat "$TMP_DIR/b.out"))"
fi
[[ "$(ls -A "$state/images" | sort | tr '\n' ' ')" == "skiplec-ci:backend-test skiplec-ci:frontend " ]] ||
  fail "run images were not all removed or existing tags were touched: $(ls -A "$state/images")"
[[ "$(cat "$state/images/skiplec-ci:frontend")" == existing-frontend ]] ||
  fail "existing skiplec-ci:frontend tag changed"
[[ "$(cat "$state/images/skiplec-ci:backend-test")" == existing-backend-test ]] ||
  fail "existing skiplec-ci:backend-test tag changed"
[[ -z "$(ls -A "$state/containers")" ]] ||
  fail "containers left after concurrent runs: $(ls -A "$state/containers")"

# A failed smoke fails the run and still removes its image, also when the daemon
# first fails to list images.
state="$TMP_DIR/smoke-fail"
mkdir -p "$state/images" "$state/containers"
make_checkout "$TMP_DIR/checkout-fail" F
status=0
(
  cd "$TMP_DIR/checkout-fail"
  PATH="$TMP_DIR/bin:$PATH" FAKE_DOCKER_DIR="$state" FAKE_DOCKER_RUN_EXIT=23 FAKE_DOCKER_LS_FAILS_TWICE=1 \
    bash scripts/ci.sh container-frontend
) >"$TMP_DIR/fail.out" 2>&1 || status=$?
[[ "$status" -ne 0 ]] || fail "a failing smoke must fail ci.sh: $(cat "$TMP_DIR/fail.out")"
[[ -z "$(ls -A "$state/images")" ]] ||
  fail "a failed smoke left images: $(ls -A "$state/images")"

# TERM during the smoke stops the run with 143 and removes images and containers,
# including a container the daemon creates just after its client was stopped.
state="$TMP_DIR/term"
mkdir -p "$state/images" "$state/containers"
make_checkout "$TMP_DIR/checkout-term" T
ready="$TMP_DIR/term.ready"
(
  cd "$TMP_DIR/checkout-term"
  PATH="$TMP_DIR/bin:$PATH" FAKE_DOCKER_DIR="$state" \
    FAKE_DOCKER_RUN_READY="$ready" FAKE_DOCKER_RUN_HOLD=1 FAKE_DOCKER_RUN_LATE=1 \
    bash scripts/ci.sh container-frontend
) >"$TMP_DIR/term.out" 2>&1 &
pid=$!
for _ in $(seq 100); do [[ -f "$ready" ]] && break; sleep 0.05; done
[[ -f "$ready" ]] || { kill -KILL "$pid" 2>/dev/null || true; fail "the smoke never started"; }
kill -TERM "$pid"
status=0; wait_for_exit "$pid" 10 || status=$?
[[ "$status" -eq 143 ]] || fail "TERM during smoke should exit 143, got $status: $(cat "$TMP_DIR/term.out")"
sleep 0.5  # past the late container's creation
[[ -z "$(ls -A "$state/images")" ]] ||
  fail "TERM left images: $(ls -A "$state/images")"
[[ -z "$(ls -A "$state/containers")" ]] ||
  fail "TERM left containers: $(ls -A "$state/containers")"

# TERM while a finished run cleans up lets the cleanup complete.
state="$TMP_DIR/term-cleanup"
mkdir -p "$state/images" "$state/containers"
ready="$TMP_DIR/term-cleanup.ready"
(
  cd "$TMP_DIR/checkout-term"
  PATH="$TMP_DIR/bin:$PATH" FAKE_DOCKER_DIR="$state" FAKE_DOCKER_RM_READY="$ready" \
    exec bash scripts/ci.sh container-frontend
) >"$TMP_DIR/term-cleanup.out" 2>&1 &
pid=$!
for _ in $(seq 100); do [[ -f "$ready" ]] && break; sleep 0.05; done
[[ -f "$ready" ]] || fail "the cleanup never started"
pkill -TERM -P "$pid" || true  # a signal to the group also reaches the docker client
kill -TERM "$pid"
wait_for_exit "$pid" 10 || true
[[ -z "$(ls -A "$state/images")" ]] ||
  fail "TERM during cleanup left images: $(ls -A "$state/images")"

# TERM to ci-local.sh interrupts its ci.sh child, which cleans up before the
# wrapper exits with 143.
state="$TMP_DIR/local-term"
mkdir -p "$state/images" "$state/containers" "$TMP_DIR/local-log"
make_checkout "$TMP_DIR/checkout-local" L
ready="$TMP_DIR/local-term.ready"
(
  cd "$TMP_DIR/checkout-local"
  PATH="$TMP_DIR/bin:$PATH" FAKE_DOCKER_DIR="$state" \
    FAKE_DOCKER_RUN_READY="$ready" FAKE_DOCKER_RUN_HOLD=1 \
    CI_LOCAL_LOG_DIR="$TMP_DIR/local-log" \
    bash scripts/ci-local.sh container-frontend
) >"$TMP_DIR/local-term.out" 2>&1 &
pid=$!
for _ in $(seq 100); do [[ -f "$ready" ]] && break; sleep 0.05; done
[[ -f "$ready" ]] || { kill -KILL "$pid" 2>/dev/null || true; fail "ci-local's smoke never started"; }
kill -TERM "$pid"
status=0; wait_for_exit "$pid" 10 || status=$?
[[ "$status" -eq 143 ]] || fail "TERM to ci-local should exit 143, got $status: $(cat "$TMP_DIR/local-term.out")"
[[ -z "$(ls -A "$state/images")" ]] ||
  fail "ci-local TERM left images: $(ls -A "$state/images")"
[[ -z "$(ls -A "$state/containers")" ]] ||
  fail "ci-local TERM left containers: $(ls -A "$state/containers")"

# INT to the process group stops the whole containers stage: no build retry
# after cleanup, no process left in the group and the frontend slot is free.
state="$TMP_DIR/int"
slot_dir="$TMP_DIR/int-slots"
interrupt_file="$TMP_DIR/int.interrupt"
mkdir -p "$state/images" "$state/containers" "$slot_dir"
make_checkout "$TMP_DIR/checkout-int" I
build_count=2
if [[ -f "$ROOT_DIR/scripts/ci-internal.sh" ]]; then
  cp "$ROOT_DIR/scripts/ci-internal.sh" "$TMP_DIR/checkout-int/scripts/"
  mkdir -p "$TMP_DIR/checkout-int/backend"
  cp "$TMP_DIR/checkout-int/marker" "$TMP_DIR/checkout-int/backend/"
  build_count=9
fi
(
  cd "$TMP_DIR/checkout-int"
  PATH="$TMP_DIR/bin:$PATH" FAKE_DOCKER_DIR="$state" \
    FAKE_DOCKER_BUILD_INTERRUPT="$interrupt_file" \
    SKIPLEC_SLOT_DIR="$slot_dir" DOCKER_BUILD_RETRY_DELAY=1 \
    exec perl -e '$SIG{INT} = "DEFAULT"; setpgrp(0, 0); exec @ARGV' \
      bash scripts/ci.sh containers
) >"$TMP_DIR/int.out" 2>&1 &
pid=$!
CHILD_PGID="$pid"
for _ in $(seq 300); do
  count=0
  [[ ! -d "$interrupt_file.ready" ]] || \
    count="$(find "$interrupt_file.ready" -type f | wc -l | tr -d ' ')"
  (( count >= build_count )) && break
  sleep 0.1
done
count=0
[[ ! -d "$interrupt_file.ready" ]] || \
  count="$(find "$interrupt_file.ready" -type f | wc -l | tr -d ' ')"
[[ "$count" -ge "$build_count" ]] ||
  fail "only $count of $build_count container builds reached the interrupt point: $(cat "$TMP_DIR/int.out")"
: >"$interrupt_file"
kill -INT -- "-$pid"
status=0
wait_for_exit "$pid" 20 || status=$?
[[ "$status" -eq 130 ]] ||
  fail "INT during containers should exit 130, got $status: $(cat "$TMP_DIR/int.out")"
sleep 3
[[ -z "$(ls -A "$state/images")" ]] ||
  fail "INT left images: $(ls -A "$state/images")"
[[ -z "$(ls -A "$state/containers")" ]] ||
  fail "INT left containers: $(ls -A "$state/containers")"
if pgrep -g "$pid" >/dev/null; then
  fail "INT left processes in group $pid: $(pgrep -g "$pid" | tr '\n' ' ')"
fi
if command -v flock >/dev/null; then
  flock -n "$slot_dir/skiplec-heavy.lock" true ||
    fail "INT did not release the frontend slot"
fi
CHILD_PGID=""

echo "ci image isolation tests passed"
