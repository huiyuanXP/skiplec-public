"""Owner-scoped initial placement and explicit moves of a note's task folder."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Literal

from fastapi import HTTPException

from app.auth.dependencies import CurrentUser
from app.core.config import settings
from app.core.db import engine
from app.notes.share_helpers import find_note_file_metadata
from app.persistence import task_jobs
from app.persistence.data_api import DataApiTransaction
from app.persistence.sql_transaction import SqlTransaction

Transaction = SqlTransaction | DataApiTransaction


@contextmanager
def _transaction() -> Iterator[Transaction]:
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        with task_jobs._database().transaction() as transaction:
            yield transaction
    else:
        with engine.begin() as connection:
            yield SqlTransaction(connection)


def _owned_folder(tx: Transaction, owner: str, folder_id: str) -> dict | None:
    # Serialize placement with moving the entire folder to another course.
    lock = " FOR SHARE" if isinstance(tx, DataApiTransaction) or engine.dialect.name == "postgresql" else ""
    rows = tx.query(
        """SELECT id, course_id FROM note_folders
           WHERE clerk_user_id = :owner AND kind = 'note' AND deleted_at IS NULL
             AND CAST(id AS text) = CAST(:folder_id AS text)""" + lock,
        {"owner": owner, "folder_id": folder_id},
    )
    return rows[0] if rows else None


def require_owned_folder(user: CurrentUser, folder_id: str | None) -> str | None:
    """Return the course of a live folder for an explicit move."""
    if folder_id is None:
        return None
    with _transaction() as tx:
        folder = _owned_folder(tx, user.clerk_user_id, folder_id)
    if folder is None:
        raise HTTPException(status_code=404, detail="Folder not found")
    return folder["course_id"]


_INSERT = """
INSERT INTO task_jobs (
    id, clerk_user_id, type, status, short_id, folder_id, course_id,
    model, original_filename, progress, note_sort_order, note_pinned, created_at, updated_at
) VALUES (
    CAST(:task AS text), :owner, 'note', 'completed', CAST(:task AS text), :folder, :course,
    '', '', 0, 0, FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
)
ON CONFLICT (id) """
_MOVE = """
DO UPDATE SET folder_id = excluded.folder_id,
              course_id = CASE WHEN :keep_course THEN task_jobs.course_id ELSE excluded.course_id END,
              updated_at = CURRENT_TIMESTAMP
WHERE task_jobs.clerk_user_id = excluded.clerk_user_id
"""


def place_note(
    user: CurrentUser,
    task_id: str,
    *,
    action: Literal["create", "folder", "course"],
    folder_id: str | None = None,
    course_id: str | None = None,
) -> None:
    initial = action == "create"
    owner = user.clerk_user_id
    with _transaction() as tx:
        folder = _owned_folder(tx, owner, folder_id) if folder_id else None
        if folder:
            folder_id = folder["id"]
            course_id = folder["course_id"]
        else:
            if folder_id is not None and not initial:
                raise HTTPException(status_code=404, detail="Folder not found")
            folder_id = None
            if course_id is not None and not tx.query(
                """SELECT id FROM courses WHERE clerk_user_id = :owner AND deleted_at IS NULL
                   AND CAST(id AS text) = CAST(:course AS text)""",
                {"owner": owner, "course": course_id},
            ):
                if not initial:
                    raise HTTPException(status_code=404, detail="Course not found")
                course_id = None

        params = {"task": task_id, "owner": owner, "folder": folder_id, "course": course_id}
        if initial:
            # Concurrent sources and late retries must preserve even an explicit move to the root.
            tx.execute(_INSERT + "DO NOTHING", params)
        elif not tx.execute(_INSERT + _MOVE, {**params, "keep_course": action == "folder" and not folder}):
            raise HTTPException(status_code=404, detail="Note not found")


def save_initial_placement(
    user: CurrentUser, task_id: str, folder_id: str | None, course_id: str | None
) -> None:
    if not (folder_id or course_id):
        return
    # Existing file-only notes already belong to the uncategorized root.
    if find_note_file_metadata(user.username, task_id) is None:
        place_note(user, task_id, folder_id=folder_id, course_id=course_id, action="create")
