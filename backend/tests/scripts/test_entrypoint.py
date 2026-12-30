import os
import subprocess
from pathlib import Path

import pytest

SCRIPT_PATH = Path(__file__).parents[2] / "scripts" / "entrypoint.sh"
MIGRATION = ["alembic", "upgrade", "head"]


def write_executable(path: Path, body: str) -> None:
    path.write_text(f"#!/bin/sh\n{body}\n")
    path.chmod(0o755)


def run_entrypoint(tmp_path: Path, command: list[str]) -> list[list[str]]:
    """Run the real script against fake programs and return each recorded call as [name, *args]."""
    log = tmp_path / "calls.log"
    # Answers the database probes: reachable, critical tables present.
    write_executable(tmp_path / "python", "echo yes")
    for name in ("alembic", "celery", "pytest", "uvicorn"):
        write_executable(tmp_path / name, f"""{{ printf '%s|' "${{0##*/}}" "$@"; echo; }} >> '{log}'""")

    result = subprocess.run(
        ["bash", str(SCRIPT_PATH), *command],
        env={**os.environ, "PATH": f"{tmp_path}{os.pathsep}{os.environ['PATH']}"},
        capture_output=True,
        text=True,
        timeout=30,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    return [line.split("|")[:-1] for line in log.read_text().splitlines()]


@pytest.mark.parametrize("by_absolute_path", [False, True])
def test_celery_starts_without_migrating(tmp_path: Path, by_absolute_path: bool) -> None:
    program = str(tmp_path / "celery") if by_absolute_path else "celery"
    args = ["-A", "app.core.celery_app", "worker"]

    assert run_entrypoint(tmp_path, [program, *args]) == [["celery", *args]]


@pytest.mark.parametrize(
    "command",
    [
        ["pytest", "tests/test_celery_app.py", "-k", "queue or retry"],
        ["uvicorn", "app.main:app"],
    ],
)
def test_other_programs_start_after_migrating(tmp_path: Path, command: list[str]) -> None:
    assert run_entrypoint(tmp_path, command) == [MIGRATION, command]
