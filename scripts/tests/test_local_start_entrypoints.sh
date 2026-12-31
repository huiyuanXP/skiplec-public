#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

FAKE_BIN="$TMP_DIR/bin"
mkdir -p "$FAKE_BIN"
LOG_FILE="$TMP_DIR/docker.log"
compose="${1:-docker-compose.local.yml}"
minimum="${2:-10}"
export STARTUP_CHECK="${3:-}"

# The upgrade example chains git pull and compose up on one line.
cat >"$FAKE_BIN/git" <<'FAKE_GIT'
#!/usr/bin/env bash
exit 0
FAKE_GIT
cat >"$FAKE_BIN/docker" <<'FAKE_DOCKER'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *" up "* ]]; then
  if [[ -n "$STARTUP_CHECK" ]]; then "$STARTUP_CHECK" "$HOME"; fi
  printf 'up:%s\n' "$*" >>"$FAKE_DOCKER_LOG"
fi
exit 0
FAKE_DOCKER
chmod 755 "$FAKE_BIN/docker" "$FAKE_BIN/git"
export FAKE_DOCKER_LOG="$LOG_FILE"

# Run each documented startup with a fresh HOME.
python3 - "$ROOT_DIR" "$TMP_DIR/cases" "$compose" "$minimum" "$STARTUP_CHECK" <<'PY'
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
out = pathlib.Path(sys.argv[2])
compose = sys.argv[3]
out.mkdir(parents=True, exist_ok=True)


def blocks(text):
    return re.findall(r"```bash\n(.*?)```", text, re.S)


def compose_up(line):
    return (
        "docker compose" in line
        and re.search(r"(?:^|\s)up(?:\s|$)", line)
        and compose in line
    )


def startup_lines(lines, source, index):
    if not any(compose_up(line) for line in lines):
        return None
    selected = []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("mkdir -p -m 700 ~/.skiplec/credential"):
            selected.append(stripped)
        elif compose_up(stripped):
            if sys.argv[5]:
                assert selected, f"{source} block {index} starts {compose} before preparing credentials"
            selected.append(stripped)
    assert selected, (source, index, lines)
    return selected


cases = []
# Internal stacks are documented in the Chinese version only.
for source_name in ("README.md", "README.zh-CN.md", "deploy/README.md", "deploy/README.zh-CN.md"):
    text = (root / source_name).read_text()
    for index, block in enumerate(blocks(text)):
        selected = startup_lines(block.replace("\\\n", " ").splitlines(), source_name, index)
        if selected is None:
            continue
        case = f"{source_name.replace('/', '-')}-{index}"
        (out / f"{case}.sh").write_text("\n".join(selected) + "\n")
        cases.append(case)

assert len(cases) >= int(sys.argv[4]), cases
PY

for case_file in "$TMP_DIR"/cases/*.sh; do
  case="$(basename "$case_file" .sh)"
  HOME_DIR="$TMP_DIR/home-$case"
  mkdir -p "$HOME_DIR"
  rm -f "$LOG_FILE"
  HOME="$HOME_DIR" PATH="$FAKE_BIN:$PATH" bash -eu "$case_file"
  if [[ ! -s "$LOG_FILE" ]]; then
    echo "documented $case startup did not reach compose up" >&2
    exit 1
  fi
  if [[ -n "$STARTUP_CHECK" ]]; then "$STARTUP_CHECK" "$HOME_DIR"; fi
done

echo "$compose start entrypoint tests passed"
