"""One-time migration of Vibe Study explanation trash to per-deletion snapshot files.

    python -m app.vibe_study.migrate_deleted_explanations [--username NAME ...] [--apply]

A marker in `artifact_trash` whose `item_id` is the note's task id used to point at the current
`explanations/<task_id>.json`. The run gives each such marker a deletion id `<task_id>.<12 hex>`,
keeps its `name` and `deleted_at`, and moves the current file to
`deleted_explanations/<deletion id>.json`. A marker whose current file is confirmed absent has
nothing to restore: a rehearsal counts it as missing and keeps it, while `--apply` removes it
inside the explanation lock. A storage read failure is reported as a failure and keeps the marker.
Without `--apply` the run only reads and prints counts. Markers that already carry a deletion id
stay as they are, so the run can be repeated. The run exits non-zero when a marker fails or the
marker and snapshot counts do not match the migration.
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Sequence
from dataclasses import dataclass

from app.chat.service import conversation_service
from app.notes.trash_store import _transaction
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import get_user_app_dir
from app.vibe_study.artifacts import (
    ROOT_DIR,
    TASK_ID,
    VibeArtifacts,
    locked_explanation,
    new_deleted_explanation_id,
)

logger = get_logger(__name__)


@dataclass(frozen=True)
class Counts:
    migrated: int = 0
    missing: int = 0

    def __add__(self, other: Counts) -> Counts:
        return Counts(self.migrated + other.migrated, self.missing + other.missing)

    def __str__(self) -> str:
        return f"migrated={self.migrated} missing={self.missing}"


def _marker_ids(clerk_user_id: str) -> list[str]:
    with _transaction() as transaction:
        rows = transaction.query(
            """SELECT CAST(item_id AS text) AS item_id FROM artifact_trash
            WHERE clerk_user_id = :user AND kind = 'explanation'""",
            {"user": clerk_user_id},
        )
    return sorted(str(row["item_id"]) for row in rows)


def _old_marker_ids(clerk_user_id: str) -> list[str]:
    return [item_id for item_id in _marker_ids(clerk_user_id) if TASK_ID.fullmatch(item_id)]


def _marker_count(clerk_user_id: str) -> int:
    return len(_marker_ids(clerk_user_id))


def _snapshot_count(username: str) -> int:
    directory = get_user_app_dir(username, os.path.join(ROOT_DIR, "deleted_explanations"))
    return len(UniversalFileHandler.list_files(directory, "*.json", strict=True))


def _swap_old_marker(clerk_user_id: str, task_id: str, delete_id: str) -> None:
    with _transaction() as transaction:
        rows = transaction.query(
            """INSERT INTO artifact_trash (clerk_user_id, kind, item_id, name, deleted_at)
            SELECT clerk_user_id, kind, CAST(:delete_id AS text), name, deleted_at FROM artifact_trash
            WHERE clerk_user_id = :user AND kind = 'explanation' AND item_id = :old_id
            RETURNING item_id""",
            {"user": clerk_user_id, "old_id": task_id, "delete_id": delete_id},
        )
        if not rows:
            raise RuntimeError(f"Explanation marker {task_id} disappeared")
        transaction.execute(
            """DELETE FROM artifact_trash
            WHERE clerk_user_id = :user AND kind = 'explanation' AND item_id = :old_id""",
            {"user": clerk_user_id, "old_id": task_id},
        )


def _drop_old_marker(clerk_user_id: str, task_id: str) -> None:
    with _transaction() as transaction:
        rows = transaction.query(
            """DELETE FROM artifact_trash
            WHERE clerk_user_id = :user AND kind = 'explanation' AND item_id = :old_id
            RETURNING item_id""",
            {"user": clerk_user_id, "old_id": task_id},
        )
        if not rows:
            raise RuntimeError(f"Explanation marker {task_id} disappeared")


def migrate_task(username: str, clerk_user_id: str, task_id: str, *, apply: bool) -> bool:
    """Migrate one old marker; False when its current explanation file is confirmed absent.

    With `apply`, a missing current file removes the marker under the explanation lock. A storage
    read failure raises and keeps the marker under its old id.
    """
    artifacts = VibeArtifacts(username)
    with locked_explanation(username, task_id):
        document = artifacts.read_explanation(task_id)
        if document is None:
            if apply:
                _drop_old_marker(clerk_user_id, task_id)
            return False
        if not apply:
            return True
        delete_id = new_deleted_explanation_id(task_id)
        artifacts.write_deleted_explanation(delete_id, document)
        try:
            _swap_old_marker(clerk_user_id, task_id, delete_id)
            artifacts.delete_explanation(task_id)
        except Exception:
            try:
                artifacts.delete_deleted_explanation(delete_id)
            except Exception:
                logger.warning("Could not remove a migration snapshot", exc_info=True)
            raise
    return True


def _account_owners(selected: list[str] | None, parser: argparse.ArgumentParser) -> dict[str, str]:
    owners = {username: clerk_user_id for clerk_user_id, username in conversation_service.list_storage_owners()}
    if selected is None:
        return dict(sorted(owners.items()))
    if unknown := [username for username in selected if username not in owners]:
        parser.error(f"unknown user: {', '.join(unknown)}")
    return {username: owners[username] for username in dict.fromkeys(selected)}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Move deleted Vibe Study explanations to snapshot files.")
    parser.add_argument("--username", action="append", help="limit the run to this user; repeatable")
    parser.add_argument("--apply", action="store_true", help="write the result; without it the run only reads")
    args = parser.parse_args(argv)

    selected = _account_owners(args.username, parser)
    try:
        markers_before = sum(_marker_count(clerk_user_id) for clerk_user_id in selected.values())
        snapshots_before = sum(_snapshot_count(username) for username in selected)
    except Exception as exc:
        print(f"could not count before migration: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1

    total = Counts()
    failures = 0
    for username, clerk_user_id in selected.items():
        try:
            task_ids = _old_marker_ids(clerk_user_id)
        except Exception as exc:
            failures += 1
            print(f"{username}: failed: {type(exc).__name__}: {exc}", file=sys.stderr)
            continue
        for task_id in task_ids:
            try:
                migrated = migrate_task(username, clerk_user_id, task_id, apply=args.apply)
            except Exception as exc:  # One damaged note must not hold back the others.
                failures += 1
                print(f"{username}/{task_id}: failed: {type(exc).__name__}: {exc}", file=sys.stderr)
                continue
            if migrated:
                total = total + Counts(migrated=1)
                print(f"{username}/{task_id}: migrated")
            else:
                total = total + Counts(missing=1)
                action = "marker removed" if args.apply else "marker kept"
                print(f"{username}/{task_id}: explanation file missing; {action}")

    try:
        markers_after = sum(_marker_count(clerk_user_id) for clerk_user_id in selected.values())
        snapshots_after = sum(_snapshot_count(username) for username in selected)
    except Exception as exc:
        print(f"could not count after migration: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    print(
        f"{'applied' if args.apply else 'rehearsal'}: {total} "
        f"markers={markers_before}->{markers_after} snapshots={snapshots_before}->{snapshots_after}"
    )
    if args.apply:
        mismatch = (
            markers_after != markers_before - total.missing
            or snapshots_after != snapshots_before + total.migrated
        )
    else:
        mismatch = markers_after != markers_before or snapshots_after != snapshots_before
    if mismatch:
        print("counts changed unexpectedly", file=sys.stderr)
    return 1 if failures or mismatch else 0


if __name__ == "__main__":
    raise SystemExit(main())
