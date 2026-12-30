"""RDS Data API repository for single-level note folders."""

from __future__ import annotations

import os
from dataclasses import dataclass
from datetime import datetime
from functools import cache
from uuid import uuid4

import boto3  # type: ignore[import-untyped]

from app.persistence.data_api import DataApiDatabase


class NoteFolderError(RuntimeError):
    """A note-folder persistence operation failed."""


@dataclass(frozen=True)
class NoteFolder:
    id: str
    clerk_user_id: str
    name: str
    sort_order: int
    is_collapsed: bool
    course_id: str | None
    created_at: datetime
    updated_at: datetime


_COLUMNS = """
id,
clerk_user_id,
name,
sort_order,
is_collapsed,
course_id,
created_at,
updated_at
""".strip()

_LIST_SQL = f"""
SELECT {_COLUMNS}
FROM note_folders
WHERE clerk_user_id = :clerk_user_id
  AND kind = 'note'
  AND deleted_at IS NULL
ORDER BY sort_order, created_at
""".strip()

_INSERT_SQL = f"""
INSERT INTO note_folders (id, clerk_user_id, name, sort_order, course_id)
VALUES (:id, :clerk_user_id, :name, :sort_order, :course_id)
RETURNING {_COLUMNS}
""".strip()

_UPDATE_SQL = f"""
UPDATE note_folders
SET name = COALESCE(:name, name),
    sort_order = COALESCE(:sort_order, sort_order),
    is_collapsed = COALESCE(:is_collapsed, is_collapsed),
    updated_at = CURRENT_TIMESTAMP
WHERE id = :id
  AND clerk_user_id = :clerk_user_id
  AND kind = 'note'
  AND deleted_at IS NULL
RETURNING {_COLUMNS}
""".strip()


def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise NoteFolderError(f"{name} is required")
    return value


@cache
def _database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=_required_environment("DATABASE_CLUSTER_ARN"),
        secret_arn=_required_environment("DATABASE_SECRET_ARN"),
        database=_required_environment("DATABASE_NAME"),
    )


def _folder(row: dict) -> NoteFolder:
    try:
        return NoteFolder(
            id=str(row["id"]),
            clerk_user_id=str(row["clerk_user_id"]),
            name=str(row["name"]),
            sort_order=int(row["sort_order"]),
            is_collapsed=bool(row["is_collapsed"]),
            course_id=str(row["course_id"]) if row.get("course_id") else None,
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )
    except (KeyError, TypeError, ValueError):
        raise NoteFolderError("RDS Data API returned an invalid note folder") from None


def list_folders(clerk_user_id: str) -> list[NoteFolder]:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_LIST_SQL, {"clerk_user_id": clerk_user_id})
    except Exception as exc:
        raise NoteFolderError("Note folder listing failed") from exc
    return [_folder(row) for row in rows]


def create_folder(
    clerk_user_id: str,
    name: str,
    sort_order: int = 0,
    course_id: str | None = None,
) -> NoteFolder:
    name = name.strip()
    if not 1 <= len(name) <= 256:
        raise NoteFolderError("Note folder name must be 1-256 characters")
    parameters = {
        "id": str(uuid4()),
        "clerk_user_id": clerk_user_id,
        "name": name,
        "sort_order": sort_order,
        "course_id": course_id,
    }
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_INSERT_SQL, parameters)
    except Exception as exc:
        raise NoteFolderError("Note folder creation failed") from exc
    if len(rows) != 1:
        raise NoteFolderError("Note folder creation returned no row")
    return _folder(rows[0])


def update_folder(
    clerk_user_id: str,
    folder_id: str,
    *,
    name: str | None = None,
    sort_order: int | None = None,
    is_collapsed: bool | None = None,
) -> NoteFolder | None:
    parameters = {
        "id": folder_id,
        "clerk_user_id": clerk_user_id,
        "name": name.strip() if name is not None else None,
        "sort_order": sort_order,
        "is_collapsed": is_collapsed,
    }
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_UPDATE_SQL, parameters)
    except Exception as exc:
        raise NoteFolderError("Note folder update failed") from exc
    if not rows:
        return None
    if len(rows) != 1:
        raise NoteFolderError("Note folder update returned more than one row")
    return _folder(rows[0])
