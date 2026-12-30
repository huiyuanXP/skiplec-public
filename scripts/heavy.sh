#!/usr/bin/env bash
# Run one heavy frontend command (vitest, eslint, typecheck, build, browser smoke) in a machine-wide slot.
#   heavy.sh <command> [args...]
# The exit code is the command's. One to three existing test files after `vitest run` start at once, without a slot and
# whatever memory is free.
#
# Sourced for `acquire_slot <FRONTEND|BACKEND> <peak MB>`. A slot is one of the class's lock files, held until the shell
# and its children exit. A nested command that already holds a slot of the class for the same directory reuses it.
# Merge commands (SKIPLEC_SLOT_PRIORITY=1) take the next frontend slot, then alternate with ordinary waiters.
# A command starts when a slot is free and the memory left after every command that is still
# growing covers its own peak; with no slot in use anywhere it always starts. A second frontend command also needs 6 GB
# free. After two minutes of waiting, a command's peak is kept free from the other class's later arrivals. Where free
# memory cannot be read, the slots alone limit what runs together.
# Before parallel work, `slot_parts <max parts> <MB per part>` prints how many parts fit and reserves their combined peak
# in the caller's frontend slot so later commands leave room for them to grow.
# The first lock file of each class is also taken with plain `flock <file> <command>`.
# Runs on Linux and macOS, whose system bash is 3.2.

SLOT_DIR="${SKIPLEC_SLOT_DIR:-/tmp}"
SLOT_MEMINFO="${SKIPLEC_MEMINFO:-/proc/meminfo}"
SLOT_FRONTEND=(skiplec-heavy.lock skiplec-heavy-2.lock)
SLOT_BACKEND=(skiplec-test-stack.lock skiplec-test-stack-2.lock skiplec-test-stack-3.lock)
FRONTEND_PEAK_MB="${HEAVY_PEAK_MB:-4000}"
SECOND_FRONTEND_MIN_MB=6000
SLOT_GROWTH_SECONDS=120   # after this long a command's memory shows up in the free memory
SLOT_PATIENCE_SECONDS=120

# Print the free memory in MB, or fail where the platform offers no reading.
available_mb() {
  if [[ -r "$SLOT_MEMINFO" ]]; then
    awk '/^MemAvailable/{print int($2 / 1024); found = 1} END{exit !found}' "$SLOT_MEMINFO"
  elif command -v vm_stat >/dev/null; then
    vm_stat | awk '
      /page size of/{for (i = 1; i < NF; i++) if ($i == "of") size = $(i + 1)}
      /^Pages (free|inactive|speculative):/{pages += $NF}
      END{if (!size || !pages) exit 1; print int(pages * size / 1048576)}'
  else
    return 1
  fi
}

# Whether free memory covers <needed MB>. Unknown free memory never holds a command back.
memory_covers() {
  local free
  free="$(available_mb)" || return 0
  (( free >= $1 ))
}

# Lock an open file descriptor for as long as this shell keeps it open: lock_fd <fd> [nowait]
lock_fd() {
  if command -v flock >/dev/null; then
    flock ${2:+-n} "$1"
  else
    # macOS has the system call but no flock command. 2 is LOCK_EX, 4 is LOCK_NB.
    perl -e 'open(my $file, ">&=", $ARGV[0]) or exit 2; exit(flock($file, $ARGV[1] ? 6 : 2) ? 0 : 1)' "$1" "${2:-}"
  fi
}

# Print "<slots in use> <MB they may still take> <frontend slots in use>". A holder that wrote its pid, peak and start time counts until it
# stops growing; one that used plain flock wrote nothing, so it always counts, as a typical command of its class.
slots_in_use() {
  local name file pid peak start used=0 pending=0 frontend=0
  for name in "${SLOT_FRONTEND[@]}" "${SLOT_BACKEND[@]}"; do
    file="$SLOT_DIR/$name"
    [[ "$file" != "${1:-}" ]] || continue
    [[ -e "$file" ]] || continue
    (lock_fd 5 nowait) 5>>"$file" && continue
    used=$((used + 1)) pid="" peak="" start=""
    [[ " ${SLOT_FRONTEND[*]} " != *" $name "* ]] || frontend=$((frontend + 1))
    { read -r pid peak; read -r start; } <"$file"
    if [[ -n "$start" ]] && kill -0 "$pid" 2>/dev/null; then
      (( $(date +%s) - start >= SLOT_GROWTH_SECONDS )) || pending=$((pending + peak))
    else
      [[ " ${SLOT_BACKEND[*]} " == *" $name "* ]] && peak=2000 || peak=2500
      pending=$((pending + peak))
    fi
  done
  echo "$used $pending $frontend"
}

# Reserve the largest peak among long-waiting queue heads that arrived before <my start>.
kept_for_waiter() {
  local file="$SLOT_DIR/skiplec-$1-queue.lock" pid="" peak="" start="" kept=0
  [[ "$1" != FRONTEND ]] || kept="$(kept_for_waiter MERGE "$2")"
  [[ ! -e "$file" ]] || { read -r pid peak; read -r start; } <"$file"
  if [[ -n "$start" ]] && (( peak > kept && start < $2 && $(date +%s) - start >= SLOT_PATIENCE_SECONDS )) && kill -0 "$pid" 2>/dev/null
  then kept="$peak"; fi
  echo "$kept"
}

# Take a free lock file of the class when memory allows: try_slot <class> <peak MB> [waiting since]. Runs under the admission lock, so
# two starts never count the same free memory.
try_slot() {
  local class="$1" peak="$2" since="${3:-$(date +%s)}" fd=8 other=BACKEND used pending frontend kept needed name pid
  local -a names
  names=("${SLOT_FRONTEND[@]}")
  [[ "$class" != BACKEND ]] || { fd=9; other=FRONTEND; names=("${SLOT_BACKEND[@]}"); }
  read -r used pending frontend < <(slots_in_use)
  kept="$(kept_for_waiter "$other" "$since")"
  needed=$((peak + pending + kept))
  [[ "$class" != FRONTEND ]] || (( frontend == 0 || needed >= SECOND_FRONTEND_MIN_MB )) || needed="$SECOND_FRONTEND_MIN_MB"
  (( used == 0 )) || memory_covers "$needed" || return 1
  pid="${BASHPID:-$(exec sh -c 'echo "$PPID"')}"  # bash 3.2 has no BASHPID, and $$ is wrong in a subshell
  for name in "${names[@]}"; do
    eval "exec $fd>>\"\$SLOT_DIR/\$name\""
    if lock_fd "$fd" nowait; then
      printf '%s %s\n%s\n' "$pid" "$peak" "$(date +%s)" >"$SLOT_DIR/$name"
      [[ "$class" != FRONTEND ]] || export SLOT_FILE_FRONTEND="$SLOT_DIR/$name"
      return 0
    fi
    eval "exec $fd>&-"
  done
  return 1
}

acquire_slot() {
  local class="$1" peak="$2" started="$SECONDS" admitted="" since held=""
  eval "held=\"\${SLOT_HELD_$class-}\""
  [[ "$held" != "$SLOT_DIR" ]] || return 0
  since="$(date +%s)"
  # Each queue has one polling head. Only a live lock holder competes for the next turn.
  local queue="$class" other=MERGE turn="$SLOT_DIR/skiplec-FRONTEND-turn" waiting next
  if [[ "$class" == FRONTEND && "${SKIPLEC_SLOT_PRIORITY:-}" == 1 ]]; then queue=MERGE; other=FRONTEND; fi
  local file="$SLOT_DIR/skiplec-$queue-queue.lock"
  exec 7>>"$file"
  lock_fd 7 & wait "$!"  # in the background, so a caller's signal trap runs at once
  printf '%s %s\n%s\n' "$$" "$peak" "$since" >"$file"
  while :; do
    exec 6>>"$SLOT_DIR/skiplec-slot-admission.lock"
    lock_fd 6
    waiting="" next="$queue"
    if [[ "$class" == FRONTEND ]] && ! (lock_fd 5 nowait) 5>>"$SLOT_DIR/skiplec-$other-queue.lock"; then
      waiting=1 next=MERGE
      [[ ! -s "$turn" ]] || next=FRONTEND
    fi
    if [[ "$queue" == "$next" ]] && try_slot "$class" "$peak" "$since"; then
      admitted=1
      if [[ "$queue" == MERGE && -n "$waiting" ]]; then echo 1 >"$turn"
      elif [[ "$queue" == FRONTEND ]]; then : >"$turn"; fi
      : >"$file"
      exec 7>&-
    fi
    exec 6>&-
    [[ -z "$admitted" ]] || break
    sleep 2
  done
  export "SLOT_HELD_$class=$SLOT_DIR"
  (( SECONDS - started < 5 )) || echo "[slot] $class slot after $((SECONDS - started))s" >&2
}

slot_parts() {
  local parts="$1" peak="$2" file="" name now free pending kept pid
  lock_fd 6 || return 1
  now="$(date +%s)"
  # Older parents pass the directory alone, so only a known slot can replace its own reservation.
  if [[ "${SLOT_HELD_FRONTEND:-}" == "$SLOT_DIR" ]]; then
    for name in "${SLOT_FRONTEND[@]}"; do
      [[ "${SLOT_FILE_FRONTEND:-}" != "$SLOT_DIR/$name" ]] || file="$SLOT_DIR/$name"
    done
  fi
  if free="$(available_mb)"; then
    read -r _ pending _ < <(slots_in_use "$file")
    kept="$(kept_for_waiter BACKEND "$now")"
    parts=$(((free - pending - kept) / peak))
    (( parts >= 1 )) || parts=1
    (( parts <= $1 )) || parts="$1"
  fi
  if [[ -n "$file" ]]; then
    read -r pid _ <"$file" || return 1
    printf '%s %s\n%s\n' "$pid" "$((parts * peak))" "$now" >"$file" || return 1
  fi
  echo "$parts"
} 6>>"$SLOT_DIR/skiplec-slot-admission.lock"

# True for `... vitest run <1-3 existing test files>`, with any --flag[=value], and the common flags whose value may follow.
is_small_vitest() {
  local files=0
  while [[ $# -gt 0 && "$1" != vitest ]]; do shift; done
  [[ "${2:-}" == run ]] || return 1
  shift 2
  while [[ $# -gt 0 ]]; do
    case "$1" in
      -t|--testNamePattern|--reporter|--environment|--pool|--config|--testTimeout) shift ;;
      --coverage*) return 1 ;;
      -*) ;;
      *) [[ -f "$1" && "$1" == *.test.* ]] || return 1; files=$((files + 1)) ;;
    esac
    shift
  done
  (( files >= 1 && files <= 3 ))
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -uo pipefail
  [[ $# -gt 0 ]] || { echo "usage: heavy.sh <command> [args...]" >&2; exit 2; }
  is_small_vitest "$@" || acquire_slot FRONTEND "$FRONTEND_PEAK_MB"
  # One vitest worker per core would starve the commands in the other slots.
  export VITEST_MIN_THREADS="${VITEST_MIN_THREADS:-1}" VITEST_MAX_THREADS="${VITEST_MAX_THREADS:-4}"
  "$@"
fi
