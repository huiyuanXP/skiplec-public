#!/usr/bin/env python3
"""Fail when mypy reports errors that are not in the reviewed baseline."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from collections import Counter
from collections.abc import Iterable
from pathlib import Path

FingerprintCounts = Counter[str]
BACKEND_ROOT = Path(__file__).resolve().parents[1]


def fingerprints_from_lines(lines: Iterable[str]) -> FingerprintCounts:
    fingerprints: FingerprintCounts = Counter()
    for raw_line in lines:
        if not raw_line.strip():
            continue
        item = json.loads(raw_line)
        if item.get("severity") != "error":
            continue
        fingerprint = "|".join(
            (
                str(item["file"]),
                str(item.get("code") or "unknown"),
                str(item["message"]),
            )
        )
        fingerprints[fingerprint] += 1
    return fingerprints


def find_regressions(
    current: FingerprintCounts,
    baseline: FingerprintCounts,
) -> tuple[FingerprintCounts, FingerprintCounts]:
    return current - baseline, baseline - current


def run_mypy(targets: list[str]) -> tuple[FingerprintCounts, str]:
    command = [
        sys.executable,
        "-m",
        "mypy",
        *targets,
        "--python-version",
        "3.12",
        "--ignore-missing-imports",
        "--show-error-codes",
        "--output=json",
        "--cache-dir=/tmp/mypy-cache",
    ]
    result = subprocess.run(
        command,
        cwd=BACKEND_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode not in (0, 1):
        if result.stdout:
            print(result.stdout, file=sys.stderr)
        if result.stderr:
            print(result.stderr, file=sys.stderr)
        raise RuntimeError(f"mypy failed to run (exit {result.returncode})")
    return fingerprints_from_lines(result.stdout.splitlines()), result.stderr


def load_baseline(path: Path) -> FingerprintCounts:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if payload.get("version") != 1 or not isinstance(payload.get("errors"), dict):
        raise ValueError(f"unsupported mypy baseline format: {path}")
    return Counter({str(key): int(value) for key, value in payload["errors"].items()})


def write_baseline(path: Path, errors: FingerprintCounts) -> None:
    payload = {
        "version": 1,
        "errors": dict(sorted(errors.items())),
    }
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def print_counts(prefix: str, errors: FingerprintCounts, *, file: object = sys.stdout) -> None:
    for fingerprint, count in sorted(errors.items()):
        print(f"{prefix} {count}x {fingerprint}", file=file)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("targets", nargs="*", default=["app"])
    parser.add_argument(
        "--baseline",
        type=Path,
        default=BACKEND_ROOT / "mypy-baseline.json",
    )
    parser.add_argument("--write-baseline", action="store_true")
    args = parser.parse_args()

    baseline_path = args.baseline if args.baseline.is_absolute() else BACKEND_ROOT / args.baseline
    current, diagnostics = run_mypy(args.targets)
    if diagnostics.strip():
        print(diagnostics, file=sys.stderr, end="")

    if args.write_baseline:
        write_baseline(baseline_path, current)
        print(f"wrote {sum(current.values())} mypy errors to {baseline_path}")
        return 0

    if not baseline_path.is_file():
        print(f"mypy baseline is missing: {baseline_path}", file=sys.stderr)
        return 2

    baseline = load_baseline(baseline_path)
    new_errors, resolved_errors = find_regressions(current, baseline)
    if resolved_errors:
        print_counts("RESOLVED", resolved_errors)
    if new_errors:
        print_counts("NEW", new_errors, file=sys.stderr)
        print(
            f"mypy baseline failed: {sum(new_errors.values())} new error(s)",
            file=sys.stderr,
        )
        return 1

    print(
        f"mypy baseline passed: {sum(current.values())} known error(s), "
        f"{sum(resolved_errors.values())} resolved"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
