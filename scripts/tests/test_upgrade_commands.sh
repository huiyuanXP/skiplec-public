#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

FAKE_BIN="$TMP_DIR/bin"
mkdir -p "$FAKE_BIN"
DOCKER_LOG="$TMP_DIR/docker.log"
GIT_LOG="$TMP_DIR/git.log"

# Fake tools record every call so the tests can assert the documented order.
cat >"$FAKE_BIN/git" <<'FAKE_GIT'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_GIT_LOG"
exit 0
FAKE_GIT
cat >"$FAKE_BIN/docker" <<'FAKE_DOCKER'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_DOCKER_LOG"
if [[ "$*" == *" run --rm backup"* ]]; then
  exit "$FAKE_BACKUP_STATUS"
fi
if [[ "$*" == *" run --rm restore"* ]]; then
  exit "$FAKE_RESTORE_STATUS"
fi
exit 0
FAKE_DOCKER
chmod 755 "$FAKE_BIN/docker" "$FAKE_BIN/git"
export FAKE_DOCKER_LOG="$DOCKER_LOG" FAKE_GIT_LOG="$GIT_LOG"

MANIFEST="$TMP_DIR/manifest.tsv"
python3 - "$ROOT_DIR" "$TMP_DIR/cases" "$MANIFEST" <<'PY'
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
out = pathlib.Path(sys.argv[2])
manifest = pathlib.Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=True)

manifest_lines = []
for name in ("README.md", "README.zh-CN.md", "deploy/README.md"):
    blocks = re.findall(r"```bash\n(.*?)```", (root / name).read_text(), re.S)
    counts = {"upgrade": 0, "restore": 0}
    for index, block in enumerate(blocks, 1):
        if "git pull" in block and "up -d" in block:
            kind = "upgrade"
        elif "run --rm restore" in block and "up -d" in block:
            kind = "restore"
        else:
            continue
        counts[kind] += 1
        path = out / f"{name.replace('/', '-')}-{kind}-{index}.sh"
        path.write_text(block if block.endswith("\n") else block + "\n")
        manifest_lines.append(f"{name}\t{index}\t{kind}\t{path}")
    for kind in counts:
        if counts[kind] < 1:
            sys.exit(f"{name}: expected at least one {kind} bash block")

manifest.write_text("\n".join(manifest_lines) + "\n")
PY

fail() {
  echo "$*" >&2
  exit 1
}

run_block() {
  local script_file="$1" stdin_file="$2" backup_status="$3" restore_status="$4"
  local home_dir="$TMP_DIR/home"
  mkdir -p "$home_dir"
  rm -f "$DOCKER_LOG" "$GIT_LOG"
  # Documented snippets run with plain bash so a failed step stops the chain exactly as when pasted.
  set +e
  OUTPUT="$(
    cd "$ROOT_DIR" &&
      env HOME="$home_dir" PATH="$FAKE_BIN:$PATH" \
        FAKE_BACKUP_STATUS="$backup_status" FAKE_RESTORE_STATUS="$restore_status" \
        bash "$script_file" <"$stdin_file" 2>&1
  )"
  STATUS=$?
  set -e
}

printf '%s\n' '' >"$TMP_DIR/empty-stdin"
printf '%s\n%s\n' 'skiplec-2024-01-01.tar.gz' 'v1.0.0' >"$TMP_DIR/restore-stdin"

while IFS=$'\t' read -r source index kind script_file; do
  label="$source bash block $index ($kind)"

  if [[ "$kind" == upgrade ]]; then
    if ! grep -Fq -- "run --rm backup" "$script_file"; then
      fail "$label: upgrade command does not run 'run --rm backup'"
    fi

    run_block "$script_file" "$TMP_DIR/empty-stdin" 2 0
    if [[ "$STATUS" == 0 ]]; then
      fail "$label: upgrade exited 0 after backup failed (output: $OUTPUT)"
    fi
    if grep -Eq '(^| )up( |$)' "$DOCKER_LOG" 2>/dev/null; then
      fail "$label: upgrade started the app after backup failed: $(tr '\n' ';' <"$DOCKER_LOG")"
    fi

    run_block "$script_file" "$TMP_DIR/empty-stdin" 0 0
    if [[ "$STATUS" != 0 ]]; then
      fail "$label: upgrade failed when backup succeeded (status $STATUS, output: $OUTPUT)"
    fi
    backup_line="$(grep -n -- ' run --rm backup' "$DOCKER_LOG" | head -n1 | cut -d: -f1 || true)"
    up_line="$(grep -nE '(^| )up( |$)' "$DOCKER_LOG" | head -n1 | cut -d: -f1 || true)"
    if [[ -z "$backup_line" || -z "$up_line" ]]; then
      fail "$label: upgrade did not call both backup and up: $(tr '\n' ';' <"$DOCKER_LOG")"
    fi
    if (( backup_line >= up_line )); then
      fail "$label: upgrade ran backup after starting the app: $(tr '\n' ';' <"$DOCKER_LOG")"
    fi
  else
    run_block "$script_file" "$TMP_DIR/restore-stdin" 0 19
    if [[ "$STATUS" == 0 ]]; then
      fail "$label: restore exited 0 after restore failed (output: $OUTPUT)"
    fi
    if grep -Eq '(^| )up( |$)' "$DOCKER_LOG" 2>/dev/null; then
      fail "$label: restore started the app after restore failed: $(tr '\n' ';' <"$DOCKER_LOG")"
    fi
    if grep -Eq '(^| )checkout( |$)' "$GIT_LOG" 2>/dev/null; then
      fail "$label: restore switched revisions after restore failed: $(tr '\n' ';' <"$GIT_LOG")"
    fi
  fi
done <"$MANIFEST"

echo "upgrade and restore command tests passed"
