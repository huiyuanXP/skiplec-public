#!/usr/bin/env bash
# Contract of backend-test.sh around Docker: an interrupted run stops its Docker client and removes only its own stack,
# and only stacks the script labelled are ever reclaimed.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
export TMP_DIR SKIPLEC_SLOT_DIR="$TMP_DIR" LIVE_PID="$$"
fail() { echo "FAIL: $1" >&2; exit 1; }

mkdir "$TMP_DIR/bin"
cat >"$TMP_DIR/bin/docker" <<'STUB'
#!/bin/sh
echo "$*" >>"$TMP_DIR/calls"
case "$*" in
  compose*" run "*)
    for arg in "$@"; do case "$arg" in /dev/fd/*) cat "$arg" >"$TMP_DIR/override" ;; esac; done
    if [ -n "${STUB_RUN_EXIT:-}" ]; then
      for file in "$TMP_DIR"/skiplec-test-stack*.lock; do [ -s "$file" ] && cat "$file"; done >"$TMP_DIR/slot"
      exit "$STUB_RUN_EXIT"
    fi
    echo $$ >"$TMP_DIR/client"; exec sleep 60 ;;
  "network ls --filter label=skiplec.backend-test --format"*)
    printf 'skiplec-other-pid%s\nskiplec-dead-pid999999999\n' "$LIVE_PID" ;;
  # An unfiltered listing also shows projects of others.
  "network ls --format"*)
    printf 'skiplec-other-pid%s\nskiplec-local\nskiplec-preview-pid999999999\nskiplec-dead-pid999999999\n' "$LIVE_PID" ;;
esac
STUB
chmod +x "$TMP_DIR/bin/docker"

cd "$ROOT_DIR"
PATH="$TMP_DIR/bin:$PATH" scripts/backend-test.sh tests/shared/test_user_paths.py &
runner="$!"
for _ in $(seq 200); do [[ -s "$TMP_DIR/client" ]] && break; sleep 0.05; done
[[ -s "$TMP_DIR/client" ]] || fail "pytest never started"
kill -TERM "$runner"
status=0; wait "$runner" || status=$?
[[ "$status" -eq 143 ]] || fail "an interrupted run must exit with 143, got $status"
! kill -0 "$(cat "$TMP_DIR/client")" 2>/dev/null || fail "the Docker client outlived the interrupted run"

removed="$(sed -n 's/^ps -aq --filter label=com.docker.compose.project=//p' "$TMP_DIR/calls")"
[[ "$(sed -n 1p <<<"$removed")" == skiplec-dead-pid999999999 ]] || fail "a stack whose owner died must be removed first"
[[ "$(sed -n 2p <<<"$removed")" == skiplec-test-*-pid"$runner" && "$(wc -l <<<"$removed")" -eq 2 ]] ||
  fail "an interrupted run must remove its own stack and leave the others: $removed"
grep -Fq 'networks: {default: {labels: {skiplec.backend-test: "true"}}}' "$TMP_DIR/override" ||
  fail "the stack's network must carry the label that later runs reclaim it by"
grep -Fq -- "-f $ROOT_DIR/deploy/docker-compose.test.yml " "$TMP_DIR/calls" ||
  fail "pytest must use the isolated Compose file"
if grep -Fq -- '--profile' "$TMP_DIR/calls"; then
  fail "all test services must start without a profile"
fi
: >"$TMP_DIR/calls"
rm -f "$TMP_DIR/slot"
status=0
PATH="$TMP_DIR/bin:$PATH" STUB_RUN_EXIT=1 scripts/backend-test.sh --types || status=$?
[[ "$status" -eq 1 ]] || fail "--types must return the check's exit code, got $status"
grep -Fq -- '--no-deps' "$TMP_DIR/calls" || fail "--types must run without the database"
grep -Fq -- '--entrypoint' "$TMP_DIR/calls" || fail "--types must replace the image entrypoint"
grep -Fq -- ' backend-test python scripts/check_mypy_baseline.py' "$TMP_DIR/calls" ||
  fail "--types must run the backend type check"
! grep -Fq pytest "$TMP_DIR/calls" || fail "--types must not run pytest"
[[ "$(sed -n 1p "$TMP_DIR/slot" | cut -d' ' -f2)" == 2000 ]] ||
  fail "--types must take one backend slot at the serial peak: $(cat "$TMP_DIR/slot")"
removed="$(sed -n 's/^ps -aq --filter label=com.docker.compose.project=//p' "$TMP_DIR/calls")"
[[ "$(sed -n 1p <<<"$removed")" == skiplec-dead-pid999999999 ]] || fail "a stack whose owner died must be removed first"
[[ "$(sed -n 2p <<<"$removed")" == skiplec-test-*-pid* && "$(wc -l <<<"$removed")" -eq 2 ]] ||
  fail "--types must remove its own stack and leave the others: $removed"

: >"$TMP_DIR/calls"
status=0
PATH="$TMP_DIR/bin:$PATH" STUB_RUN_EXIT=3 scripts/backend-test.sh --types extra || status=$?
[[ "$status" -ne 0 ]] || fail "--types with extra arguments must fail"
! grep -Fq ' run ' "$TMP_DIR/calls" || fail "--types with extra arguments must not start a container"
echo "backend-test.sh contract passed"
