"""RDS Data API repository for task metadata reads and basic writes."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Sequence
from functools import cache
from typing import Any

import boto3  # type: ignore[import-untyped]

from app.persistence.data_api import DataApiDatabase, DataApiTransaction, joined_transaction

# Statuses of a task that still has work or a waiting user: the single definition behind
# `TaskService` active checks and the Data API listing below.
ACTIVE_STATUS_VALUES = ("uploading", "pending", "processing", "generating_grid", "awaiting_outline_review")
# A paused outline review has no executor, so it stays recoverable for as long as the row exists;
# every other recoverable status only counts within `RECOVERY_WINDOW_HOURS`.
AWAITING_REVIEW_STATUS = "awaiting_outline_review"
RECOVERY_WINDOW_HOURS = 24


class TaskJobsError(RuntimeError):
    """A task metadata operation failed."""


_COLUMNS = """
id,
clerk_user_id,
type,
status,
folder_id,
course_id,
note_sort_order,
note_pinned,
shared_source_task_id,
model,
original_filename,
short_id,
display_name,
progress,
current_step,
error_message,
result,
created_at,
updated_at
""".strip()

_SELECT_BY_ID_SQL = f"""
SELECT {_COLUMNS}
FROM task_jobs
WHERE id = CAST(:id AS text)
""".strip()

_LIST_SQL = f"""
SELECT {_COLUMNS}
FROM task_jobs
WHERE clerk_user_id = :clerk_user_id
ORDER BY created_at DESC
""".strip()

_WINDOWED_RECOVERABLE_LITERALS = ", ".join(
    f"'{status}'" for status in (*ACTIVE_STATUS_VALUES, "failed") if status != AWAITING_REVIEW_STATUS
)

_LIST_ACTIVE_SQL = f"""
SELECT {_COLUMNS}
FROM task_jobs
WHERE clerk_user_id = :clerk_user_id
  AND (
    status = '{AWAITING_REVIEW_STATUS}'
    OR (
      status IN ({_WINDOWED_RECOVERABLE_LITERALS})
      AND created_at >= CURRENT_TIMESTAMP - INTERVAL '{RECOVERY_WINDOW_HOURS} hours'
    )
  )
ORDER BY created_at DESC
""".strip()

_ACTIVE_STATUS_LITERALS = ", ".join(f"'{status}'" for status in ACTIVE_STATUS_VALUES)

_LIST_BY_FOLDER_SQL = f"""
SELECT {_COLUMNS}
FROM task_jobs
WHERE clerk_user_id = :clerk_user_id
  AND short_id = :short_id
  AND type = :task_type
ORDER BY created_at DESC
""".strip()

_LIST_INCOMPLETE_BY_FOLDER_SQL = f"""
SELECT {_COLUMNS}
FROM task_jobs
WHERE clerk_user_id = :clerk_user_id
  AND short_id = :short_id
  AND status IN ({_ACTIVE_STATUS_LITERALS})
ORDER BY created_at DESC
""".strip()

_CREATE_SQL = f"""
INSERT INTO task_jobs (
    id,
    clerk_user_id,
    type,
    status,
    model,
    original_filename,
    short_id,
    progress,
    result
)
VALUES (
    :id,
    :clerk_user_id,
    :type,
    'pending',
    :model,
    :original_filename,
    :short_id,
    0,
    CAST(:result_json AS jsonb)
)
RETURNING {_COLUMNS}
""".strip()


def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise TaskJobsError(f"{name} is required")
    return value


@cache
def _database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=_required_environment("DATABASE_CLUSTER_ARN"),
        secret_arn=_required_environment("DATABASE_SECRET_ARN"),
        database=_required_environment("DATABASE_NAME"),
    )


def _row(row: dict[str, Any]) -> dict[str, Any]:
    result = dict(row)
    result_value = result.get("result")
    if isinstance(result_value, str):
        try:
            result["result"] = json.loads(result_value)
        except json.JSONDecodeError:
            result["result"] = None
    return result


def get_task(task_id: str) -> dict[str, Any] | None:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_SELECT_BY_ID_SQL, {"id": task_id})
    except Exception as exc:
        raise TaskJobsError("Task metadata lookup failed") from exc
    if not rows:
        return None
    if len(rows) != 1:
        raise TaskJobsError("Task metadata lookup returned more than one row")
    return _row(rows[0])


def list_tasks(clerk_user_id: str) -> list[dict[str, Any]]:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_LIST_SQL, {"clerk_user_id": clerk_user_id})
    except Exception as exc:
        raise TaskJobsError("Task metadata listing failed") from exc
    return [_row(row) for row in rows]


def list_active_tasks(clerk_user_id: str) -> list[dict[str, Any]]:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_LIST_ACTIVE_SQL, {"clerk_user_id": clerk_user_id})
    except Exception as exc:
        raise TaskJobsError("Active task listing failed") from exc
    return [_row(row) for row in rows]


def list_tasks_by_folder(clerk_user_id: str, short_id: str, task_type: str) -> list[dict[str, Any]]:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _LIST_BY_FOLDER_SQL,
                {"clerk_user_id": clerk_user_id, "short_id": short_id, "task_type": task_type},
            )
    except Exception as exc:
        raise TaskJobsError("Task listing by folder failed") from exc
    return [_row(row) for row in rows]


def list_incomplete_tasks_by_folder(clerk_user_id: str, short_id: str) -> list[dict[str, Any]]:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _LIST_INCOMPLETE_BY_FOLDER_SQL,
                {"clerk_user_id": clerk_user_id, "short_id": short_id},
            )
    except Exception as exc:
        raise TaskJobsError("Incomplete task listing failed") from exc
    return [_row(row) for row in rows]


def create_task(
    *,
    task_id: str,
    clerk_user_id: str,
    task_type: str,
    model: str,
    original_filename: str,
    short_id: str | None,
    result: dict[str, Any] | None = None,
) -> dict[str, Any]:
    parameters = {
        "id": task_id,
        "clerk_user_id": clerk_user_id,
        "type": task_type,
        "model": model,
        "original_filename": original_filename,
        "short_id": short_id,
        "result_json": None
        if result is None
        else json.dumps(result, separators=(",", ":"), allow_nan=False),
    }
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_CREATE_SQL, parameters)
    except Exception as exc:
        raise TaskJobsError("Task metadata creation failed") from exc
    if len(rows) != 1:
        raise TaskJobsError("Task metadata creation returned no row")
    return _row(rows[0])


_UPDATE_STATUS_SQL = """
UPDATE task_jobs
SET status = :status,
    model = COALESCE(:model, model),
    progress = COALESCE(:progress, progress),
    current_step = COALESCE(:current_step, current_step),
    error_message = :error_message,
    result = CASE
        WHEN :merge_result = true
        THEN COALESCE(result, '{}'::jsonb) || CAST(:result_json AS jsonb)
        ELSE result
    END,
    updated_at = CURRENT_TIMESTAMP
WHERE id = CAST(:id AS text){guard}
RETURNING {columns}
""".replace("{columns}", _COLUMNS).strip()

_SELECT_BY_IDS_SQL = f"""
SELECT {_COLUMNS}
FROM task_jobs
WHERE id IN (SELECT jsonb_array_elements_text(CAST(:ids AS jsonb)))
""".strip()

_INSERT_MISSING_TASKS_SQL = """
INSERT INTO task_jobs (id, clerk_user_id, type, status, short_id)
SELECT ids.id, :clerk_user_id, 'note', 'completed', ids.id
FROM jsonb_array_elements_text(CAST(:ids AS jsonb)) AS ids(id)
ON CONFLICT (id) DO NOTHING
""".strip()

_SET_FOLDER_MANY_SQL = """
UPDATE task_jobs
SET folder_id = CAST(:folder_id AS uuid),
    course_id = CASE
        WHEN CAST(:folder_id AS uuid) IS NULL THEN course_id
        ELSE CAST(:folder_course_id AS uuid)
    END,
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_user_id = :clerk_user_id
  AND id IN (SELECT jsonb_array_elements_text(CAST(:ids AS jsonb)))
""".strip()

_SET_COURSE_MANY_SQL = """
UPDATE task_jobs
SET course_id = CAST(:course_id AS uuid),
    folder_id = NULL,
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_user_id = :clerk_user_id
  AND id IN (SELECT jsonb_array_elements_text(CAST(:ids AS jsonb)))
""".strip()

_REORDER_SQL = """
UPDATE task_jobs
SET note_sort_order = :sort_order,
    updated_at = CURRENT_TIMESTAMP
WHERE id = CAST(:id AS text)
  AND clerk_user_id = :clerk_user_id
""".strip()


_SET_PINNED_SQL = """
UPDATE task_jobs
SET note_pinned = :pinned,
    updated_at = CURRENT_TIMESTAMP
WHERE id = CAST(:id AS text)
  AND clerk_user_id = :clerk_user_id
RETURNING id
""".strip()


_STATUS_LITERAL = re.compile(r"[a-z_]+")


def _update_status_sql(blocked_statuses: Sequence[str], *, idle: bool = False, run_id: bool = False) -> str:
    """Status UPDATE that skips rows already in one of `blocked_statuses`.

    `idle` also skips a row updated within the last `:idle_seconds`; `run_id` skips a row
    whose execution run is present and differs from `:run_id`.

    The Data API has no array parameters, so statuses are inlined as literals
    after validation against the enum value shape.
    """
    for status in blocked_statuses:
        if not _STATUS_LITERAL.fullmatch(status):
            raise ValueError(f"Invalid task status literal: {status!r}")
    guard = ""
    if blocked_statuses:
        literals = ", ".join(f"'{status}'" for status in blocked_statuses)
        guard = f"\n  AND status NOT IN ({literals})"
    if idle:
        guard += "\n  AND updated_at < CURRENT_TIMESTAMP - CAST(:idle_seconds AS double precision) * INTERVAL '1 second'"
    if run_id:
        guard += (
            "\n  AND COALESCE(result->'execution'->>'run_id', CAST(:run_id AS text))"
            " = CAST(:run_id AS text)"
        )
    return _UPDATE_STATUS_SQL.replace("{guard}", guard)


def update_task_status(
    task_id: str,
    status: str,
    *,
    progress: int | None = None,
    current_step: str | None = None,
    error_message: str | None = None,
    result: dict[str, Any] | None = None,
    model: str | None = None,
    run_id: str | None = None,
    blocked_statuses: Sequence[str] = (),
    idle_seconds: float | None = None,
    transaction: DataApiTransaction | None = None,
) -> dict[str, Any] | None:
    """Update a task row; returns None when no row matched (missing, blocked, idle or superseded).

    With `run_id`, the row matches only while its stored execution run is absent or equal.
    With `transaction`, the update commits or rolls back with it.
    """
    merge_result = isinstance(result, dict)
    result_json = json.dumps(result or {}, separators=(",", ":"), allow_nan=False)
    parameters: dict[str, Any] = {
        "id": task_id,
        "status": status,
        "model": model,
        "progress": progress,
        "current_step": current_step,
        "error_message": error_message,
        "merge_result": merge_result,
        "result_json": result_json,
    }
    if run_id is not None:
        parameters["run_id"] = run_id
    if idle_seconds is not None:
        parameters["idle_seconds"] = idle_seconds
    sql = _update_status_sql(blocked_statuses, idle=idle_seconds is not None, run_id=run_id is not None)
    try:
        with joined_transaction(transaction, _database) as active:
            rows = active.query(sql, parameters)
    except Exception as exc:
        raise TaskJobsError("Task status update failed") from exc
    if not rows:
        return None
    if len(rows) != 1:
        raise TaskJobsError("Task status update returned more than one row")
    return _row(rows[0])


def get_tasks(task_ids: Sequence[str]) -> dict[str, dict[str, Any]]:
    ids = list(dict.fromkeys(task_ids))
    if not ids:
        return {}
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_SELECT_BY_IDS_SQL, {"ids": json.dumps(ids)})
    except Exception as exc:
        raise TaskJobsError("Task metadata lookup failed") from exc
    return {str(row["id"]): _row(row) for row in rows}


def set_folder_many(
    task_ids: Sequence[str],
    clerk_user_id: str,
    folder_id: str | None,
    folder_course_id: str | None = None,
) -> int:
    """Set folder and folder course on owned notes in one transaction; creates missing minimal rows."""
    ids = list(dict.fromkeys(task_ids))
    if not ids:
        return 0
    parameters = {
        "ids": json.dumps(ids),
        "clerk_user_id": clerk_user_id,
        "folder_id": folder_id,
        "folder_course_id": folder_course_id,
    }
    try:
        with _database().transaction() as transaction:
            transaction.execute(_INSERT_MISSING_TASKS_SQL, parameters)
            updated = transaction.execute(_SET_FOLDER_MANY_SQL, parameters)
            if updated != len(ids):
                raise TaskJobsError("Task folder mapping incomplete")
    except TaskJobsError:
        raise
    except Exception as exc:
        raise TaskJobsError("Task folder mapping failed") from exc
    return updated


def set_course_many(task_ids: Sequence[str], clerk_user_id: str, course_id: str | None) -> int:
    """Set course on owned notes in one transaction; creates missing minimal rows and clears folders."""
    ids = list(dict.fromkeys(task_ids))
    if not ids:
        return 0
    parameters = {"ids": json.dumps(ids), "clerk_user_id": clerk_user_id, "course_id": course_id}
    try:
        with _database().transaction() as transaction:
            transaction.execute(_INSERT_MISSING_TASKS_SQL, parameters)
            updated = transaction.execute(_SET_COURSE_MANY_SQL, parameters)
            if updated != len(ids):
                raise TaskJobsError("Task course assignment incomplete")
    except TaskJobsError:
        raise
    except Exception as exc:
        raise TaskJobsError("Task course assignment failed") from exc
    return updated


def set_sort_order(task_id: str, clerk_user_id: str, sort_order: int) -> int:
    try:
        with _database().transaction() as transaction:
            return transaction.execute(
                _REORDER_SQL,
                {
                    "id": task_id,
                    "clerk_user_id": clerk_user_id,
                    "sort_order": sort_order,
                },
            )
    except Exception as exc:
        raise TaskJobsError("Task reorder failed") from exc


def set_pinned(task_id: str, clerk_user_id: str, pinned: bool) -> bool:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _SET_PINNED_SQL,
                {"id": task_id, "clerk_user_id": clerk_user_id, "pinned": pinned},
            )
    except Exception as exc:
        raise TaskJobsError("Task pin update failed") from exc
    return len(rows) == 1


_FIND_BY_SHARED_SOURCE_SQL = """
SELECT {columns}
FROM task_jobs
WHERE clerk_user_id = :clerk_user_id
  AND shared_source_task_id = :shared_source_task_id
ORDER BY created_at DESC
LIMIT 1
""".replace("{columns}", _COLUMNS).strip()

_CREATE_IMPORTED_TASK_SQL = """
INSERT INTO task_jobs (
    id,
    clerk_user_id,
    type,
    status,
    folder_id,
    shared_source_task_id,
    short_id,
    display_name,
    note_sort_order,
    progress,
    result
)
VALUES (
    :id,
    :clerk_user_id,
    'shared_note',
    'completed',
    :folder_id,
    :shared_source_task_id,
    :id,
    :display_name,
    0,
    0,
    CAST(:result_json AS jsonb)
)
RETURNING {columns}
""".replace("{columns}", _COLUMNS).strip()


def find_by_shared_source(clerk_user_id: str, shared_source_task_id: str) -> dict[str, Any] | None:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _FIND_BY_SHARED_SOURCE_SQL,
                {
                    "clerk_user_id": clerk_user_id,
                    "shared_source_task_id": shared_source_task_id,
                },
            )
    except Exception as exc:
        raise TaskJobsError("Shared-source task lookup failed") from exc
    if not rows:
        return None
    if len(rows) != 1:
        raise TaskJobsError("Shared-source task lookup returned more than one row")
    return _row(rows[0])


def create_imported_task(
    *,
    task_id: str,
    clerk_user_id: str,
    folder_id: str,
    display_name: str,
    shared_source_task_id: str,
) -> dict[str, Any]:
    parameters = {
        "id": task_id,
        "clerk_user_id": clerk_user_id,
        "folder_id": folder_id,
        "display_name": display_name,
        "shared_source_task_id": shared_source_task_id,
        "result_json": json.dumps(
            {"imported_from_share": shared_source_task_id},
            separators=(",", ":"),
            allow_nan=False,
        ),
    }
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_CREATE_IMPORTED_TASK_SQL, parameters)
    except Exception as exc:
        raise TaskJobsError("Imported task metadata creation failed") from exc
    if len(rows) != 1:
        raise TaskJobsError("Imported task metadata creation returned no row")
    return _row(rows[0])


_CREATE_COPIED_TASK_SQL = """
INSERT INTO task_jobs (
    id,
    clerk_user_id,
    type,
    status,
    folder_id,
    course_id,
    short_id,
    display_name,
    note_sort_order,
    progress,
    result
)
VALUES (
    :id,
    :clerk_user_id,
    'note',
    'completed',
    :folder_id,
    :course_id,
    :id,
    :display_name,
    0,
    0,
    CAST(:result_json AS jsonb)
)
RETURNING {columns}
""".replace("{columns}", _COLUMNS).strip()


def create_copied_task(
    *,
    task_id: str,
    clerk_user_id: str,
    folder_id: str | None,
    course_id: str | None,
    display_name: str,
    source_task_id: str,
) -> dict[str, Any]:
    """Register a duplicated note in the source note's folder and course."""
    parameters = {
        "id": task_id,
        "clerk_user_id": clerk_user_id,
        "folder_id": folder_id,
        "course_id": course_id,
        "display_name": display_name,
        "result_json": json.dumps({"duplicated_from": source_task_id}, separators=(",", ":"), allow_nan=False),
    }
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_CREATE_COPIED_TASK_SQL, parameters)
    except Exception as exc:
        raise TaskJobsError("Copied task metadata creation failed") from exc
    if len(rows) != 1:
        raise TaskJobsError("Copied task metadata creation returned no row")
    return _row(rows[0])


_CREATE_EXPORTED_NOTE_TASK_SQL = """
INSERT INTO task_jobs (
    id,
    clerk_user_id,
    type,
    status,
    short_id,
    display_name,
    note_sort_order,
    progress,
    result
)
VALUES (
    :id,
    :clerk_user_id,
    'note',
    'completed',
    :id,
    :display_name,
    0,
    0,
    CAST(:result_json AS jsonb)
)
RETURNING {columns}
""".replace("{columns}", _COLUMNS).strip()


def create_exported_note_task(
    *,
    task_id: str,
    clerk_user_id: str,
    display_name: str,
    source_conversation_id: str,
) -> dict[str, Any]:
    """Register a note saved from a chat conversation."""
    parameters = {
        "id": task_id,
        "clerk_user_id": clerk_user_id,
        "display_name": display_name,
        "result_json": json.dumps(
            {"exported_from_conversation": source_conversation_id},
            separators=(",", ":"),
            allow_nan=False,
        ),
    }
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_CREATE_EXPORTED_NOTE_TASK_SQL, parameters)
    except Exception as exc:
        raise TaskJobsError("Exported note metadata creation failed") from exc
    if len(rows) != 1:
        raise TaskJobsError("Exported note metadata creation returned no row")
    return _row(rows[0])


_CANCEL_SUPERSEDED_NOTE_TASKS_SQL = """
UPDATE task_jobs
SET status = 'cancelled',
    updated_at = CURRENT_TIMESTAMP
WHERE short_id = :short_id
  AND clerk_user_id = :clerk_user_id
  AND type = 'note_generation'
  AND status IN ('failed', 'awaiting_outline_review')
""".strip()

_EXISTS_BY_FOLDER_SQL = """
SELECT id
FROM task_jobs
WHERE short_id = :short_id
  AND clerk_user_id = :clerk_user_id
LIMIT 1
""".strip()

_DELETE_BY_FOLDER_SQL = """
DELETE FROM task_jobs
WHERE short_id = :short_id
  AND clerk_user_id = :clerk_user_id
""".strip()

_DELETE_BY_FOLDER_TYPES_SQL = """
DELETE FROM task_jobs
WHERE short_id = :short_id
  AND clerk_user_id = :clerk_user_id
  AND type IN (SELECT jsonb_array_elements_text(CAST(:task_types AS jsonb)))
""".strip()


def cancel_superseded_note_tasks(short_id: str, clerk_user_id: str) -> int:
    try:
        with _database().transaction() as transaction:
            return transaction.execute(
                _CANCEL_SUPERSEDED_NOTE_TASKS_SQL,
                {"short_id": short_id, "clerk_user_id": clerk_user_id},
            )
    except Exception as exc:
        raise TaskJobsError("Superseded note task cancellation failed") from exc


def tasks_exist_for_folder(short_id: str, clerk_user_id: str) -> bool:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _EXISTS_BY_FOLDER_SQL,
                {"short_id": short_id, "clerk_user_id": clerk_user_id},
            )
    except Exception as exc:
        raise TaskJobsError("Task existence check failed") from exc
    return bool(rows)


def delete_tasks_by_folder(
    short_id: str, clerk_user_id: str, *, task_types: Sequence[str] | None = None
) -> int:
    if task_types is not None and not task_types:
        return 0
    sql = _DELETE_BY_FOLDER_SQL
    parameters: dict[str, Any] = {"short_id": short_id, "clerk_user_id": clerk_user_id}
    if task_types is not None:
        sql = _DELETE_BY_FOLDER_TYPES_SQL
        parameters["task_types"] = json.dumps(list(task_types))
    try:
        with _database().transaction() as transaction:
            return transaction.execute(sql, parameters)
    except Exception as exc:
        raise TaskJobsError("Task deletion by folder failed") from exc
