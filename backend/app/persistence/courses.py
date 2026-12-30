"""RDS Data API repository for courses and their prerequisite edges.

A course is an owner-scoped top-level container. Notes (`task_jobs.course_id`) and
note folders (`note_folders.course_id`) reference it; NULL means uncategorized.
Prerequisite edges live in `course_prerequisites` and are independent of
`courses.sort_order`.
"""

from __future__ import annotations

import os
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from functools import cache
from typing import Any
from uuid import uuid4

import boto3  # type: ignore[import-untyped]

from app.persistence.data_api import DataApiDatabase, DataApiTransaction

# validate(known_course_ids, existing_prerequisites) raises to reject a write.
PrerequisiteValidator = Callable[[Collection[str], Mapping[str, Collection[str]]], None]


class CourseError(RuntimeError):
    """A course persistence operation failed."""


@dataclass(frozen=True)
class CourseRecord:
    id: str
    name: str
    sort_order: int
    prerequisite_ids: tuple[str, ...]
    created_at: datetime
    updated_at: datetime


_COLUMNS = "id, clerk_user_id, name, sort_order, created_at, updated_at"

_LIST_SQL = f"""
SELECT {_COLUMNS}
FROM courses
WHERE clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
ORDER BY sort_order, created_at
""".strip()

_LOCK_SQL = """
SELECT id
FROM courses
WHERE clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
FOR UPDATE
""".strip()

# Edges to or from a trashed course stay stored (restoring the course brings them back) but are not listed.
_LIST_EDGES_SQL = """
SELECT p.course_id, p.prerequisite_id
FROM course_prerequisites p
JOIN courses c ON c.id = p.course_id
JOIN courses r ON r.id = p.prerequisite_id
WHERE c.clerk_user_id = :clerk_user_id
  AND c.deleted_at IS NULL
  AND r.deleted_at IS NULL
ORDER BY p.created_at, p.prerequisite_id
""".strip()

# Cycle checks walk every stored edge, trashed courses included, so restoring a course cannot close a cycle.
_LIST_ALL_EDGES_SQL = """
SELECT p.course_id, p.prerequisite_id
FROM course_prerequisites p
JOIN courses c ON c.id = p.course_id
WHERE c.clerk_user_id = :clerk_user_id
ORDER BY p.created_at, p.prerequisite_id
""".strip()

_INSERT_SQL = f"""
INSERT INTO courses (id, clerk_user_id, name, sort_order)
VALUES (:id, :clerk_user_id, :name, :sort_order)
RETURNING {_COLUMNS}
""".strip()

_UPDATE_SQL = f"""
UPDATE courses
SET name = COALESCE(:name, name),
    sort_order = COALESCE(:sort_order, sort_order),
    updated_at = CURRENT_TIMESTAMP
WHERE id = :id
  AND clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
RETURNING {_COLUMNS}
""".strip()

_REORDER_SQL = """
UPDATE courses
SET sort_order = :sort_order,
    updated_at = CURRENT_TIMESTAMP
WHERE id = :id
  AND clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
RETURNING id
""".strip()

# A replacement writes the prerequisites that are live now; an edge whose prerequisite sits in the
# trash stays in the table so restoring that course brings the relation back.
_DELETE_LIVE_EDGES_SQL = """
DELETE FROM course_prerequisites e
USING courses p
WHERE e.course_id = :course_id
  AND p.id = e.prerequisite_id
  AND p.clerk_user_id = :clerk_user_id
  AND p.deleted_at IS NULL
""".strip()

_INSERT_EDGE_SQL = """
INSERT INTO course_prerequisites (course_id, prerequisite_id)
VALUES (:course_id, :prerequisite_id)
""".strip()

_SET_FOLDER_COURSE_SQL = """
UPDATE note_folders
SET course_id = :course_id,
    updated_at = CURRENT_TIMESTAMP
WHERE id = :id
  AND clerk_user_id = :clerk_user_id
  AND kind = 'note'
  AND deleted_at IS NULL
RETURNING id
""".strip()

_SET_FOLDER_TASKS_COURSE_SQL = """
UPDATE task_jobs
SET course_id = :course_id,
    updated_at = CURRENT_TIMESTAMP
WHERE folder_id = :folder_id
  AND clerk_user_id = :clerk_user_id
""".strip()


def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise CourseError(f"{name} is required")
    return value


@cache
def _database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=_required_environment("DATABASE_CLUSTER_ARN"),
        secret_arn=_required_environment("DATABASE_SECRET_ARN"),
        database=_required_environment("DATABASE_NAME"),
    )


def _edges(transaction: DataApiTransaction, clerk_user_id: str, *, include_trashed: bool = False) -> dict[str, list[str]]:
    edges: dict[str, list[str]] = {}
    sql = _LIST_ALL_EDGES_SQL if include_trashed else _LIST_EDGES_SQL
    for row in transaction.query(sql, {"clerk_user_id": clerk_user_id}):
        edges.setdefault(str(row["course_id"]), []).append(str(row["prerequisite_id"]))
    return edges


def _record(row: dict[str, Any], edges: Mapping[str, Sequence[str]]) -> CourseRecord:
    try:
        course_id = str(row["id"])
        return CourseRecord(
            id=course_id,
            name=str(row["name"]),
            sort_order=int(row["sort_order"]),
            prerequisite_ids=tuple(edges.get(course_id, ())),
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )
    except (KeyError, TypeError, ValueError):
        raise CourseError("RDS Data API returned an invalid course") from None


class DataApiCourseStore:
    """Course store backed by the RDS Data API (same interface as `SqlCourseStore`)."""

    def list_courses(self, clerk_user_id: str) -> list[CourseRecord]:
        try:
            with _database().transaction() as transaction:
                rows = transaction.query(_LIST_SQL, {"clerk_user_id": clerk_user_id})
                edges = _edges(transaction, clerk_user_id)
        except Exception as exc:
            raise CourseError("Course listing failed") from exc
        return [_record(row, edges) for row in rows]

    def create_course(self, clerk_user_id: str, name: str, sort_order: int = 0) -> CourseRecord:
        parameters = {
            "id": str(uuid4()),
            "clerk_user_id": clerk_user_id,
            "name": name,
            "sort_order": sort_order,
        }
        try:
            with _database().transaction() as transaction:
                rows = transaction.query(_INSERT_SQL, parameters)
        except Exception as exc:
            raise CourseError("Course creation failed") from exc
        if len(rows) != 1:
            raise CourseError("Course creation returned no row")
        return _record(rows[0], {})

    def update_course(
        self,
        clerk_user_id: str,
        course_id: str,
        *,
        name: str | None = None,
        sort_order: int | None = None,
    ) -> CourseRecord | None:
        parameters = {
            "id": course_id,
            "clerk_user_id": clerk_user_id,
            "name": name,
            "sort_order": sort_order,
        }
        try:
            with _database().transaction() as transaction:
                rows = transaction.query(_UPDATE_SQL, parameters)
                edges = _edges(transaction, clerk_user_id) if rows else {}
        except Exception as exc:
            raise CourseError("Course update failed") from exc
        return _record(rows[0], edges) if rows else None

    def reorder_courses(self, clerk_user_id: str, course_ids: Sequence[str]) -> bool:
        """Set `sort_order` to each id's position; False (and no change) if any id is not owned."""
        try:
            with _database().transaction() as transaction:
                for position, course_id in enumerate(course_ids):
                    rows = transaction.query(
                        _REORDER_SQL,
                        {"id": course_id, "clerk_user_id": clerk_user_id, "sort_order": position},
                    )
                    if not rows:
                        raise LookupError(course_id)
        except LookupError:
            return False
        except Exception as exc:
            raise CourseError("Course reorder failed") from exc
        return True

    def replace_prerequisites(
        self,
        clerk_user_id: str,
        course_id: str,
        prerequisite_ids: Sequence[str],
        validate: PrerequisiteValidator,
    ) -> CourseRecord:
        """Validate then replace the prerequisites of one course in a single transaction.

        The user's courses are locked first so concurrent edge writes serialize.
        `validate` errors propagate unchanged and roll the transaction back.
        """
        try:
            with _database().transaction() as transaction:
                known = [
                    str(row["id"])
                    for row in transaction.query(_LOCK_SQL, {"clerk_user_id": clerk_user_id})
                ]
                existing = _edges(transaction, clerk_user_id, include_trashed=True)
                validate(known, existing)
                transaction.execute(
                    _DELETE_LIVE_EDGES_SQL, {"course_id": course_id, "clerk_user_id": clerk_user_id}
                )
                for prerequisite_id in dict.fromkeys(prerequisite_ids):
                    transaction.execute(
                        _INSERT_EDGE_SQL,
                        {"course_id": course_id, "prerequisite_id": prerequisite_id},
                    )
                rows = transaction.query(_LIST_SQL, {"clerk_user_id": clerk_user_id})
                edges = _edges(transaction, clerk_user_id)
        except ValueError:
            # Validator rejections (a ValueError subclass) keep their own type for the caller.
            raise
        except Exception as exc:
            raise CourseError("Course prerequisite update failed") from exc
        for row in rows:
            if str(row["id"]) == course_id:
                return _record(row, edges)
        raise CourseError("Course prerequisite update lost the course")

    def course_exists(self, clerk_user_id: str, course_id: str) -> bool:
        return any(course.id == course_id for course in self.list_courses(clerk_user_id))

    def set_folder_course(self, clerk_user_id: str, folder_id: str, course_id: str | None) -> bool:
        """Move a folder and all notes inside it into a course (or uncategorized)."""
        try:
            with _database().transaction() as transaction:
                rows = transaction.query(
                    _SET_FOLDER_COURSE_SQL,
                    {"id": folder_id, "clerk_user_id": clerk_user_id, "course_id": course_id},
                )
                if rows:
                    transaction.execute(
                        _SET_FOLDER_TASKS_COURSE_SQL,
                        {"folder_id": folder_id, "clerk_user_id": clerk_user_id, "course_id": course_id},
                    )
        except Exception as exc:
            raise CourseError("Folder course assignment failed") from exc
        return len(rows) == 1


store = DataApiCourseStore()
