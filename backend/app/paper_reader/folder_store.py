"""Owner-scoped storage of paper folders in `note_folders` with `kind = 'paper'`.

One SQL implementation serves both `PERSISTENCE_BACKEND` values, the same way the trash store
does: it runs on the SQLAlchemy engine or through an RDS Data API transaction. Timestamps come
from the database clock.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from app.core.config import settings
from app.core.db import engine
from app.persistence import task_jobs
from app.persistence.data_api import DataApiDatabase, DataApiTransaction
from app.persistence.sql_transaction import SqlTransaction

Transaction = SqlTransaction | DataApiTransaction

KIND = "paper"


class PaperFolderNotFoundError(LookupError):
    """No live paper folder with this id belongs to the owner."""


class PaperFolderConflictError(RuntimeError):
    """The folder id is held by another row, or the folder changed since it was read."""


@dataclass(frozen=True)
class PaperFolderRecord:
    id: str
    name: str
    sort_order: int
    is_collapsed: bool
    course_id: str | None
    version: int
    created_at: str
    updated_at: str


_COLUMNS = """
id, name, sort_order, is_collapsed, course_id, version, created_at, updated_at
""".strip()

_OWNER_FILTER = "clerk_user_id = :clerk_user_id AND kind = 'paper' AND deleted_at IS NULL"
_ID_FILTER = "CAST(id AS text) = CAST(:id AS text)"


@contextmanager
def _transaction() -> Iterator[Transaction]:
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        with _database().transaction() as transaction:
            yield transaction
    else:
        with engine.begin() as connection:
            yield SqlTransaction(connection)


def _database() -> DataApiDatabase:
    return task_jobs._database()


def _lock_clause() -> str:
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        return " FOR UPDATE"
    return " FOR UPDATE" if engine.dialect.name == "postgresql" else ""


def _iso(value: Any) -> str:
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value or "")


def _record(row: dict[str, Any]) -> PaperFolderRecord:
    return PaperFolderRecord(
        id=str(row["id"]),
        name=str(row["name"]),
        sort_order=int(row["sort_order"]),
        is_collapsed=bool(row["is_collapsed"]),
        course_id=str(row["course_id"]) if row.get("course_id") else None,
        version=int(row["version"]),
        created_at=_iso(row.get("created_at")),
        updated_at=_iso(row.get("updated_at")),
    )


def _live_folder(tx: Transaction, clerk_user_id: str, folder_id: str) -> PaperFolderRecord | None:
    rows = tx.query(
        f"""SELECT {_COLUMNS} FROM note_folders
            WHERE {_OWNER_FILTER} AND {_ID_FILTER}{_lock_clause()}""",
        {"clerk_user_id": clerk_user_id, "id": folder_id},
    )
    return _record(rows[0]) if rows else None


def list_folders(clerk_user_id: str) -> list[PaperFolderRecord]:
    with _transaction() as tx:
        rows = tx.query(
            f"""SELECT {_COLUMNS} FROM note_folders
                WHERE {_OWNER_FILTER}
                ORDER BY sort_order, created_at""",
            {"clerk_user_id": clerk_user_id},
        )
    return [_record(row) for row in rows]


def get_folder(clerk_user_id: str, folder_id: str) -> PaperFolderRecord | None:
    with _transaction() as tx:
        return _live_folder(tx, clerk_user_id, folder_id)


def create_folder(
    clerk_user_id: str, folder_id: str, name: str, course_id: str | None
) -> PaperFolderRecord:
    """Insert one folder at the end of the owner's list; a repeated id returns the existing row."""
    with _transaction() as tx:
        rows = tx.query(
            """SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM note_folders
               WHERE clerk_user_id = :clerk_user_id AND kind = 'paper' AND deleted_at IS NULL""",
            {"clerk_user_id": clerk_user_id},
        )
        sort_order = int(rows[0]["next_order"]) if rows and rows[0]["next_order"] is not None else 0
        tx.execute(
            """INSERT INTO note_folders (
                   id, clerk_user_id, name, sort_order, is_collapsed, course_id, kind, version,
                   created_at, updated_at
               ) VALUES (
                   :id, :clerk_user_id, :name, :sort_order, FALSE, :course_id, 'paper', 1,
                   CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
               )
               ON CONFLICT (id) DO NOTHING""",
            {
                "id": folder_id,
                "clerk_user_id": clerk_user_id,
                "name": name,
                "sort_order": sort_order,
                "course_id": course_id,
            },
        )
        folder = _live_folder(tx, clerk_user_id, folder_id)
    if folder is None:
        raise PaperFolderConflictError("This folder ID is already in use")
    return folder


def update_folder(
    clerk_user_id: str,
    folder_id: str,
    *,
    base_version: int,
    name: str | None = None,
    is_collapsed: bool | None = None,
) -> PaperFolderRecord:
    """Apply a rename and/or collapse change; a request that repeats the current state succeeds."""
    with _transaction() as tx:
        current = _live_folder(tx, clerk_user_id, folder_id)
        if current is None:
            raise PaperFolderNotFoundError("Folder not found")
        desired_name = current.name if name is None else name
        desired_collapsed = current.is_collapsed if is_collapsed is None else is_collapsed
        name_changed = desired_name != current.name
        if not name_changed and desired_collapsed == current.is_collapsed:
            return current
        if base_version != current.version:
            raise PaperFolderConflictError("This folder changed since it was loaded")
        version = current.version + 1 if name_changed else current.version
        rows = tx.query(
            f"""UPDATE note_folders
                SET name = :name,
                    is_collapsed = :is_collapsed,
                    version = :version,
                    updated_at = CURRENT_TIMESTAMP
                WHERE {_OWNER_FILTER} AND {_ID_FILTER}
                RETURNING {_COLUMNS}""",
            {
                "clerk_user_id": clerk_user_id,
                "id": folder_id,
                "name": desired_name,
                "is_collapsed": desired_collapsed,
                "version": version,
            },
        )
    if not rows:
        raise PaperFolderNotFoundError("Folder not found")
    return _record(rows[0])


def reorder_folders(clerk_user_id: str, ordered: Sequence[tuple[str, int]]) -> list[PaperFolderRecord]:
    """Set each listed folder's position to its index; only folders whose position changes get a new version."""
    with _transaction() as tx:
        rows = tx.query(
            f"""SELECT {_COLUMNS} FROM note_folders
                WHERE {_OWNER_FILTER}
                ORDER BY sort_order, created_at{_lock_clause()}""",
            {"clerk_user_id": clerk_user_id},
        )
        by_id = {str(row["id"]): _record(row) for row in rows}
        changes: list[tuple[PaperFolderRecord, int]] = []
        for position, (folder_id, base_version) in enumerate(ordered):
            current = by_id.get(folder_id)
            if current is None:
                raise PaperFolderNotFoundError("Folder not found")
            if current.sort_order == position:
                continue
            if base_version != current.version:
                raise PaperFolderConflictError("This folder changed since it was loaded")
            changes.append((current, position))
        for current, position in changes:
            updated = tx.query(
                f"""UPDATE note_folders
                    SET sort_order = :sort_order,
                        version = version + 1,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE {_OWNER_FILTER} AND {_ID_FILTER} AND version = :base_version
                    RETURNING id""",
                {
                    "clerk_user_id": clerk_user_id,
                    "id": current.id,
                    "sort_order": position,
                    "base_version": current.version,
                },
            )
            if not updated:
                raise PaperFolderConflictError("This folder changed since it was loaded")
        rows = tx.query(
            f"""SELECT {_COLUMNS} FROM note_folders
                WHERE {_OWNER_FILTER}
                ORDER BY sort_order, created_at""",
            {"clerk_user_id": clerk_user_id},
        )
    return [_record(row) for row in rows]
