#!/usr/bin/env bash
# Contract of the machine-wide test slots: who may start together, and what starts without a slot.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HEAVY="$ROOT_DIR/scripts/heavy.sh"
export SKIPLEC_SLOT_DIR
SKIPLEC_SLOT_DIR="$(mktemp -d)"
unset SLOT_HELD_FRONTEND SLOT_FILE_FRONTEND SKIPLEC_SLOT_PRIORITY
holders=()
cleanup() {
  [[ ${#holders[@]} -eq 0 ]] || kill "${holders[@]}" 2>/dev/null || true
  rm -rf "$SKIPLEC_SLOT_DIR"
}
trap cleanup EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }
within() { perl -e 'alarm shift; exec @ARGV' "$@"; }  # macOS has no timeout command; the alarm ends it with 142
kill_tree() {
  local pid="$1" child
  while IFS= read -r child; do
    [[ -n "$child" ]] && kill_tree "$child"
  done < <(pgrep -P "$pid" 2>/dev/null || true)
  kill "$pid" 2>/dev/null || true
}
run_limited() {
  local seconds="$1" pid i
  shift
  "$@" &
  pid=$!
  for ((i = 0; i < seconds * 20; i++)); do
    kill -0 "$pid" 2>/dev/null || { wait "$pid"; return; }
    sleep 0.05
  done
  kill_tree "$pid"
  wait "$pid" 2>/dev/null || true
  return 142
}

# shellcheck source-path=SCRIPTDIR source=../heavy.sh
source "$HEAVY"

# Free memory is read from /proc/meminfo or macOS vm_stat; without either, every caller goes on quietly.
mkdir "$SKIPLEC_SLOT_DIR/bin"
printf '%s\n' '#!/bin/sh' 'echo "Mach Virtual Memory Statistics: (page size of 16384 bytes)"' \
  'echo "Pages free:                   65536."' 'echo "Pages active:                900000."' \
  'echo "Pages inactive:              131072."' 'echo "Pages speculative:            65536."' \
  >"$SKIPLEC_SLOT_DIR/bin/vm_stat"
printf '#!/bin/sh\nexit 1\n' >"$SKIPLEC_SLOT_DIR/bin/broken"
chmod +x "$SKIPLEC_SLOT_DIR/bin/"*
SLOT_MEMINFO="$SKIPLEC_SLOT_DIR/meminfo"
printf 'MemTotal: 9000000 kB\nMemAvailable: 2048000 kB\n' >"$SLOT_MEMINFO"
[[ "$(available_mb)" == 2000 ]] || fail "MemAvailable must be read in MB"
memory_covers 2000 || fail "the full reading must fit"
memory_covers 2001 && fail "memory_covers must reject more than the reading"
SLOT_MEMINFO="$SKIPLEC_SLOT_DIR/missing"
test_path="$SKIPLEC_SLOT_DIR/bin:$PATH"
[[ "$(PATH="$test_path" available_mb)" == 4096 ]] || fail "vm_stat pages must be converted to MB"
PATH="$test_path" memory_covers 5000 && fail "the vm_stat reading must hold commands back"
mv "$SKIPLEC_SLOT_DIR/bin/broken" "$SKIPLEC_SLOT_DIR/bin/vm_stat"
unknown="$(
  exec 2>&1
  PATH="$test_path"
  available_mb && echo "printed a reading"
  memory_covers 999999 || echo "held back"
  [[ "$(slot_parts 3 999999)" == 3 ]] || echo "limited parts"
  try_slot BACKEND 999999 || echo "no first slot"
  (try_slot BACKEND 999999) || echo "no second slot"
)"
[[ -z "$unknown" ]] || fail "without a memory reading the slots alone decide, silently: $unknown"

# Without the flock command, perl takes the same lock.
exec 5>>"$SKIPLEC_SLOT_DIR/portable.lock"
# lock_fd calls command -v to select the locking implementation.
# shellcheck disable=SC2329
without_flock() { (command() { [[ "$2" != flock ]] && builtin command "$@"; }; lock_fd "$@"); }
without_flock 5 nowait || fail "perl must take a free lock"
(lock_fd 6 nowait) 6>>"$SKIPLEC_SLOT_DIR/portable.lock" && fail "the lock must outlive perl"
(without_flock 6 nowait) 6>>"$SKIPLEC_SLOT_DIR/portable.lock" && fail "perl must see a taken lock"
exec 5>&-
(without_flock 6 nowait) 6>>"$SKIPLEC_SLOT_DIR/portable.lock" || fail "closing the descriptor must free the lock"

FREE_MB=16000
available_mb() { echo "$FREE_MB"; }

# Hold a slot in another process the way backend-test.sh and heavy.sh do.
hold() {
  local ready="$SKIPLEC_SLOT_DIR/ready.$RANDOM"
  (acquire_slot "$1" "$2"; touch "$ready"; exec sleep 60) &
  holders+=("$!")
  for _ in $(seq 100); do [[ -e "$ready" ]] && return; sleep 0.05; done
  fail "no $1 slot for $2 MB"
}
# Whether a new start would be admitted now; the slot is given back at once.
admits() { (try_slot "$1" "$2"); }
release_all() { kill "${holders[@]}" 2>/dev/null || true; wait "${holders[@]}" 2>/dev/null || true; holders=(); }

[[ "$(slot_parts 3 3000)" == 3 ]] || fail "parts must stop at the requested limit"
FREE_MB=6000
[[ "$(slot_parts 3 3000)" == 2 ]] || fail "exactly two parts fit"
FREE_MB=100
[[ "$(slot_parts 3 3000)" == 1 ]] || fail "one part must always run"
[[ ! -e "$SKIPLEC_SLOT_DIR/skiplec-heavy.lock" && ! -e "$SKIPLEC_SLOT_DIR/skiplec-heavy-2.lock" ]] \
  || fail "sizing alone took a slot"

FREE_MB=9000
hold BACKEND 3000
[[ "$(slot_parts 3 3000)" == 2 ]] || fail "parts must leave room for a growing backend"
(
  acquire_slot FRONTEND 1000
  file="$SKIPLEC_SLOT_DIR/skiplec-heavy.lock"
  read -r pid _ <"$file"
  now="$(date +%s)"
  printf '%s 1000\n%s\n' "$pid" "$((now - 60))" >"$file"
  before="$(cat "$file")"
  [[ "$(unset SLOT_FILE_FRONTEND; slot_parts 3 3000)" == 1 ]] || fail "an older parent only exports the slot directory"
  [[ "$(cat "$file")" == "$before" ]] || fail "a child without a slot path rewrote a slot"
  [[ "$(SLOT_DIR="$SKIPLEC_SLOT_DIR/bin" slot_parts 3 3000)" == 3 ]] || fail "another directory has its own slots"
  [[ "$(cat "$file")" == "$before" ]] || fail "a child rewrote a slot in another directory"

  printf 'MemAvailable: %s kB\n' "$((FREE_MB * 1024))" >"$SLOT_MEMINFO"
  parts="$(SKIPLEC_MEMINFO="$SLOT_MEMINFO" BASH_ENV="$HEAVY" bash -c 'slot_parts 3 3000')"
  [[ "$parts" == 2 ]] || fail "a child must exclude its own growing slot"
  { read -r owner peak; read -r start; } <"$file"
  [[ "$owner" == "$pid" && "$peak" == 6000 && "$start" -ge "$now" && "$start" -le "$(date +%s)" ]] \
    || fail "resizing must preserve the owner and refresh the peak and growth time"
  admits BACKEND 1 && fail "a new start spent memory reserved for the parts"
  FREE_MB=10000
  admits BACKEND 1000 || fail "a new start must fit beside the resized command"
)
release_all

FREE_MB=100
admits FRONTEND 4000 || fail "an idle machine must always start one command"

FREE_MB=9000
hold FRONTEND 4000
admits BACKEND 5000 || fail "9000 MB covers a 4000 and a 5000 MB command"
admits BACKEND 5001 && fail "memory promised to a command that is still growing was given away twice"
read -r holder <"$SKIPLEC_SLOT_DIR/skiplec-heavy.lock"
printf '%s\n%s\n' "$holder" "$(($(date +%s) - 600))" >"$SKIPLEC_SLOT_DIR/skiplec-heavy.lock"
admits BACKEND 9000 || fail "a command that stopped growing already shows in the available memory"
FREE_MB=64000
hold FRONTEND 1000
admits FRONTEND 1000 && fail "both frontend slots are taken"
release_all

# A second frontend command needs 6000 MB free, also once the first stopped growing.
hold FRONTEND 4000
read -r holder <"$SKIPLEC_SLOT_DIR/skiplec-heavy.lock"
printf '%s\n%s\n' "$holder" "$(($(date +%s) - 600))" >"$SKIPLEC_SLOT_DIR/skiplec-heavy.lock"
FREE_MB=5999
admits FRONTEND 1000 && fail "a second frontend command started below 6000 MB"
admits BACKEND 2000 || fail "the frontend floor must leave backend stacks alone"
FREE_MB=6000
admits FRONTEND 4000 || fail "6000 MB must open the second frontend slot"
release_all
FREE_MB=64000
hold BACKEND 5000
FREE_MB=5999
admits FRONTEND 999 || fail "the only frontend command needs its own peak, not the floor"
release_all

# Commands that still use plain flock on the first lock file take a slot and count in full.
(exec 5>>"$SKIPLEC_SLOT_DIR/skiplec-test-stack.lock"; lock_fd 5; exec sleep 60) & holders+=("$!")
sleep 0.3
FREE_MB=6999
admits BACKEND 5000 && fail "a plain flock holder must keep its share of memory"
FREE_MB=7000
admits BACKEND 5000 || fail "a second stack fits beside a plain flock holder"
FREE_MB=64000
hold BACKEND 5000
read -r pid _ <"$SKIPLEC_SLOT_DIR/skiplec-test-stack-2.lock"
[[ "$pid" -gt 0 ]] || fail "the second stack must hold the second slot"
(lock_fd 5 nowait) 5>>"$SKIPLEC_SLOT_DIR/skiplec-test-stack.lock" && fail "the plain flock holder lost its lock"
release_all

# Two starts at the same moment never share one free amount.
FREE_MB=9000
(acquire_slot BACKEND 5000; echo x >>"$SKIPLEC_SLOT_DIR/started"; exec sleep 60) & holders+=("$!")
(acquire_slot BACKEND 5000; echo x >>"$SKIPLEC_SLOT_DIR/started"; exec sleep 60) & holders+=("$!")
sleep 1
[[ "$(wc -l <"$SKIPLEC_SLOT_DIR/started")" -eq 1 ]] || fail "two stacks started on memory for one"
release_all

# A command that has waited long keeps its memory from later arrivals of the other class, and only from those.
FREE_MB=9000
hold FRONTEND 1000
queue="$SKIPLEC_SLOT_DIR/skiplec-BACKEND-queue.lock"
printf '%s 6500\n%s\n' "$$" "$(($(date +%s) - 10))" >"$queue"
admits FRONTEND 4000 || fail "a command that just started waiting keeps nothing"
printf '%s 6500\n%s\n' "$$" "$(($(date +%s) - 300))" >"$queue"
[[ "$(slot_parts 3 2000)" == 1 ]] || fail "parts must leave room for a backend that waited long"
admits FRONTEND 4000 && fail "later arrivals must leave room for a command that waited long"
(try_slot FRONTEND 4000 "$(($(date +%s) - 600))") || fail "the longest waiter goes first"
(acquire_slot BACKEND 6500) && [[ ! -s "$queue" ]] || fail "an admitted command must leave the queue"
admits FRONTEND 4000 || fail "an admitted command keeps nothing for its wait"
release_all

# Each waiter records its first poll and its admission, then holds the slot until released.
events="$SKIPLEC_SLOT_DIR/events"
enqueue() {
  local label="$1"
  (
    sleep() { : >"$SKIPLEC_SLOT_DIR/poll.$label"; command sleep 0.05; }
    SKIPLEC_SLOT_PRIORITY="$2" acquire_slot FRONTEND 1000
    echo "$label" >>"$events"
    exec sleep 60
  ) &
  holders+=("$!")
}
wait_for_poll() {
  for _ in $(seq 100); do [[ -e "$SKIPLEC_SLOT_DIR/poll.$1" ]] && return; sleep 0.05; done
  fail "$1 did not reach the head of its queue"
}
release_for() {
  local pid="${holders[$1]}"
  kill "$pid"
  wait "$pid" 2>/dev/null || true
  for _ in $(seq 100); do
    [[ -s "$events" && "$(tail -1 "$events")" == "$2" ]] && return
    sleep 0.05
  done
  fail "expected $2 next, got $(cat "$events")"
}

# A merge gets the next free slot, then the ordinary waiter gets its turn before the next merge.
FREE_MB=16000
hold FRONTEND 1000; hold FRONTEND 1000
enqueue ordinary 0; wait_for_poll ordinary
enqueue merge1 1; wait_for_poll merge1
enqueue merge2 1
[[ ! -s "$events" ]] || fail "a waiter displaced a running command"
release_for 0 merge1
kill -0 "${holders[1]}" || fail "the other running command was interrupted"
wait_for_poll merge2
release_for 3 ordinary
release_for 2 merge2
release_all

# Ordinary commands take slots in arrival order.
hold FRONTEND 1000; hold FRONTEND 1000
enqueue first 0; wait_for_poll first
enqueue second 0
release_for 0 first
wait_for_poll second
enqueue third 0
release_for 2 second
release_for 3 third
release_all

# A killed merge leaves its queue file behind but releases the lock.
hold FRONTEND 1000; hold FRONTEND 1000
enqueue survivor 0; wait_for_poll survivor
enqueue killed 1; wait_for_poll killed
kill -KILL "${holders[3]}"
wait "${holders[3]}" 2>/dev/null || true
release_for 0 survivor
release_all

# Later backend arrivals leave room for the larger of the two long-waiting frontend peaks.
FREE_MB=9000
hold FRONTEND 1000
ordinary="$SKIPLEC_SLOT_DIR/skiplec-FRONTEND-queue.lock"
merge="$SKIPLEC_SLOT_DIR/skiplec-MERGE-queue.lock"
since="$(($(date +%s) - 300))"
printf '%s 2000\n%s\n' "$$" "$since" >"$ordinary"
printf '%s 6000\n%s\n' "$$" "$since" >"$merge"
admits BACKEND 2001 && fail "a later backend spent a waiting merge's memory"
admits BACKEND 2000 || fail "frontend reservations must use the larger peak only"
printf '%s 7000\n%s\n' "$$" "$since" >"$ordinary"
admits BACKEND 1001 && fail "a smaller merge peak displaced the ordinary reservation"
: >"$ordinary"; : >"$merge"
release_all

# A nested command reuses a slot its ancestor holds, in the same directory, for both frontend slots at once and below
# the second-frontend memory floor.
printf 'MemAvailable: 16384000 kB\n' >"$SKIPLEC_SLOT_DIR/meminfo"
export SKIPLEC_MEMINFO="$SKIPLEC_SLOT_DIR/meminfo"
nested_pids=()
nested_markers=()
for i in 1 2; do
  marker="$SKIPLEC_SLOT_DIR/nested.$i"
  nested_markers+=("$marker")
  # shellcheck disable=SC2016
  run_limited 8 env -u SLOT_HELD_FRONTEND -u SLOT_HELD_BACKEND \
    "$HEAVY" bash -c 'source "$1"; acquire_slot FRONTEND 3500; touch "$2"' _ "$HEAVY" "$marker" &
  nested_pids+=("$!")
done
for _ in $(seq 120); do
  [[ -e "${nested_markers[0]}" && -e "${nested_markers[1]}" ]] && break
  sleep 0.05
done
if [[ ! -e "${nested_markers[0]}" || ! -e "${nested_markers[1]}" ]]; then
  kill_tree "${nested_pids[0]}"
  kill_tree "${nested_pids[1]}"
  wait "${nested_pids[@]}" 2>/dev/null || true
  fail "two nested commands must both finish within the time limit"
fi
for pid in "${nested_pids[@]}"; do wait "$pid" || fail "a nested command must keep its exit code"; done

printf 'MemAvailable: 5632000 kB\n' >"$SKIPLEC_SLOT_DIR/meminfo"
# shellcheck disable=SC2016
run_limited 8 env -u SLOT_HELD_FRONTEND -u SLOT_HELD_BACKEND \
  "$HEAVY" bash -c 'source "$1"; acquire_slot FRONTEND 3500' _ "$HEAVY" \
  || fail "a nested command must reuse its slot at 5500 MB"

# A slot held in another directory is not reused; the nested command takes a slot in its own directory.
inner_dir="$SKIPLEC_SLOT_DIR/inner-slots"
other_dir="$SKIPLEC_SLOT_DIR/other-slots"
mkdir -p "$inner_dir" "$other_dir"
printf 'MemAvailable: 16384000 kB\n' >"$SKIPLEC_SLOT_DIR/meminfo"
# shellcheck disable=SC2016
run_limited 8 env -u SLOT_HELD_BACKEND SKIPLEC_SLOT_DIR="$inner_dir" SLOT_HELD_FRONTEND="$other_dir" \
  bash -c '
    source "$1"
    acquire_slot FRONTEND 3500
    exec 5>>"$SKIPLEC_SLOT_DIR/skiplec-heavy.lock"
    if lock_fd 5 nowait; then echo "the nested command reused a slot from another directory" >&2; exit 1; fi
  ' _ "$HEAVY" || fail "a slot held in another directory must not be reused"
[[ -s "$inner_dir/skiplec-heavy.lock" ]] || fail "the nested command must take a slot in its own directory"

# Small vitest runs.
cd "$ROOT_DIR"
file=frontend/utils/textDiff.test.ts
is_small_vitest npx vitest run "$file" || fail "one test file is small"
is_small_vitest npx vitest run --reporter dot --environment jsdom --testTimeout 20000 "$file" || fail "a flag's value is not a test file"
is_small_vitest env NODE_OPTIONS=--x npx vitest run --reporter=dot "$file" "$file" "$file" -t "two words" || fail "three files are small"
for args in "" "frontend/utils" "$file $file $file $file" "$file --coverage" "$file frontend/utils" "frontend/missing.test.ts"; do
  # shellcheck disable=SC2086
  is_small_vitest npx vitest run $args && fail "must queue: vitest run $args"
done
is_small_vitest npx eslint "$file" && fail "eslint must queue"

# A small run starts while both slots are taken and memory is short; other commands wait. The exit code is the command's.
FREE_MB=64000
hold FRONTEND 1; hold FRONTEND 1
printf '#!/bin/sh\nexit 7\n' >"$SKIPLEC_SLOT_DIR/bin/vitest"
chmod +x "$SKIPLEC_SLOT_DIR/bin/vitest"
printf 'MemAvailable: 102400 kB\n' >"$SKIPLEC_SLOT_DIR/meminfo"
export SKIPLEC_MEMINFO="$SKIPLEC_SLOT_DIR/meminfo"
status=0; PATH="$test_path" within 5 "$HEAVY" vitest run "$file" || status=$?
[[ "$status" -eq 7 ]] || fail "a small run must start at once and keep its exit code, got $status"
status=0; within 3 "$HEAVY" true || status=$?
[[ "$status" -eq 142 ]] || fail "a heavy command must wait for a slot, got $status"
echo "heavy.sh contract passed"
