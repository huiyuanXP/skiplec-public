#!/usr/bin/env python3
"""Reject changes to merged Alembic revisions and numbered SQL migrations.

An already merged migration is never rerun, so editing it leaves existing
databases behind. Diff the merge base (or MIGRATION_BASE) against the tree.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEV = "refs/heads/dev"
MAIN = "refs/heads/main"
PATHS = (
    ":(glob)backend/alembic/versions/*.py",
    ":(glob)backend/app/persistence/sql/[0-9]*.sql",
)
LABELS = {"M": "modified", "D": "deleted"}


def _git(root: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, check=check)


def _resolve_base(root: Path, base: str | None) -> tuple[str, str] | None:
    if base is None:
        branch = DEV
        if not (root / "scripts/ci-internal.sh").exists() and _git(
            root, "show-ref", "--verify", "--quiet", DEV, check=False
        ).returncode:
            branch = MAIN
        probe = _git(root, "merge-base", branch, "HEAD", check=False)
        if probe.returncode != 0:
            print(f"check_migrations: cannot find a merge base with {branch} (missing branch or shared history); "
                  f"fetch {branch} first or set MIGRATION_BASE to the target branch commit.", file=sys.stderr)
            return None
        base = probe.stdout.strip()
    probe = _git(root, "rev-parse", "--verify", "--quiet", f"{base}^{{commit}}", check=False)
    if probe.returncode != 0:
        print(f"check_migrations: base commit {base} is not in this clone; "
              "fetch it first or set MIGRATION_BASE to the target branch commit.", file=sys.stderr)
        return None
    sha = probe.stdout.strip()
    return sha, _git(root, "rev-parse", "--short", sha).stdout.strip()


def check(root: Path, base: str | None = None) -> int:
    resolved = _resolve_base(root, base)
    if resolved is None:
        return 2
    sha, short = resolved
    raw = _git(root, "diff", "--no-renames", "--diff-filter=a", "--name-status", "-z", sha, "--", *PATHS).stdout
    tokens = raw.split("\0")[:-1] if raw else []
    changes = [(LABELS.get(tokens[i], tokens[i].lower()), tokens[i + 1]) for i in range(0, len(tokens) - 1, 2)]
    if not changes:
        print(f"check_migrations: ok (base {short})")
        return 0
    for label, path in changes:
        print(f"{label}: {path}")
    print("check_migrations: merged migrations changed; restore these files and add a new Alembic revision or the next-numbered SQL file instead.")
    return 1


def main(root: Path = ROOT) -> int:
    return check(root, os.environ.get("MIGRATION_BASE") or None)


if __name__ == "__main__":
    sys.exit(main())
