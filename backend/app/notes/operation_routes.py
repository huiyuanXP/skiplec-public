"""
Note operations on an existing note: pin / unpin and duplicate.

Endpoints:
  POST  /batch                     Move, trash or restore up to 100 notes
  PATCH /task/{task_id}/pin        Pin or unpin a note in the sidebar list
  POST  /task/{task_id}/duplicate  Copy a note and its task files into a new note
"""

import os
import time
from collections.abc import Callable
from datetime import datetime, timezone
from posixpath import basename, dirname
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlmodel import Session, select

from app.auth.dependencies import CurrentUser, get_current_user
from app.auth.welcome_note_service import WelcomeNoteService
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import TaskJob
from app.core.errors import capture_error
from app.notes import note_store, trash
from app.notes.course_routes import require_owned_course
from app.notes.folder_routes import _ensure_data_api_task
from app.notes.heading import extract_heading
from app.notes.note_helpers import (
    NoteItem,
    _get_note_type,
    _is_auxiliary_note_file,
    _is_note_file,
    _sanitize_note_filename,
    _title_prefix,
    _update_markdown_title,
)
from app.notes.placement import require_owned_folder
from app.notes.share_helpers import save_imported_note
from app.notes.source_materials_state import SOURCE_MATERIALS_FILE
from app.notes.trash_store import get_trash_store
from app.persistence import task_jobs as data_api_tasks
from app.persistence.locking import NamedLockTimeout
from app.shared.document_ownership import paper_document_ids
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder

logger = get_logger(__name__)
router = APIRouter(route_class=trash.NoteRoute)

COPY_SUFFIX = " (copy)"
# Files that belong to the source note's own life cycle and stay behind in a copy:
# the optimistic-locking version, the source-change prompt, the material state with
# source-note keys, pre-enrichment backups, note history, presigned upload staging,
# unfinished regeneration and single-step drafts, and artifact records.
_NOT_COPIED_FILES = {".note_version", ".source_change.json", SOURCE_MATERIALS_FILE}
_NOT_COPIED_PREFIXES = (
    "note_history/",
    ".staging/",
    ".regenerate/",
    ".note_steps/",
    ".artifacts/",
    "slides_img/previous_decks/",
)


class PinNoteRequest(BaseModel):
    pinned: bool


class PinNoteResponse(BaseModel):
    success: bool
    pinned: bool


def _data_api_runtime() -> bool:
    return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"


def _validated_task_id(task_id: str) -> str:
    if not task_id or ".." in task_id or "/" in task_id or "\\" in task_id:
        raise HTTPException(status_code=400, detail="Invalid task ID")
    return task_id


def _task_folder(username: str, task_id: str) -> str:
    try:
        return resolve_user_task_folder(username, task_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid task ID") from exc


def _task_files(username: str, task_id: str) -> list[str]:
    """Relative paths of every file in the caller's own task folder; empty when it does not exist."""
    return UniversalFileHandler.list_tree(_task_folder(username, task_id))


def _owned_metadata(current_user: CurrentUser, task_id: str, files: list[str] | set[str]) -> dict:
    """Folder and course of a note the caller owns; 404 otherwise.

    Ownership means the task folder lives in the caller's namespace and no other
    user's task row claims the id. A legacy note without a task row has no
    organization (top level, no course).
    """
    if not files:
        raise HTTPException(status_code=404, detail="Note not found")
    if _data_api_runtime():
        row = data_api_tasks.get_task(task_id)
        if row is None:
            return {"folder_id": None, "course_id": None}
        if row["clerk_user_id"] != current_user.clerk_user_id:
            raise HTTPException(status_code=404, detail="Note not found")
        return {
            "folder_id": str(row["folder_id"]) if row.get("folder_id") else None,
            "course_id": str(row["course_id"]) if row.get("course_id") else None,
        }
    with Session(engine) as session:
        task = session.get(TaskJob, task_id)
        if task is None:
            return {"folder_id": None, "course_id": None}
        if task.clerk_user_id != current_user.clerk_user_id:
            raise HTTPException(status_code=404, detail="Note not found")
        return {"folder_id": task.folder_id, "course_id": task.course_id}


@router.patch("/task/{task_id}/pin", response_model=PinNoteResponse)
def pin_note(
    task_id: str,
    body: PinNoteRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> PinNoteResponse:
    """Pin or unpin a note; creates the minimal task row for a legacy note that has none."""
    _validated_task_id(task_id)
    _owned_metadata(current_user, task_id, _task_files(current_user.username, task_id))

    if _data_api_runtime():
        _ensure_data_api_task(task_id, current_user.clerk_user_id)
        data_api_tasks.set_pinned(task_id, current_user.clerk_user_id, body.pinned)
        return PinNoteResponse(success=True, pinned=body.pinned)
    with Session(engine) as session:
        task = session.exec(
            select(TaskJob).where(TaskJob.id == task_id, TaskJob.clerk_user_id == current_user.clerk_user_id)
        ).first()
        if task is None:
            task = TaskJob(
                id=task_id,
                clerk_user_id=current_user.clerk_user_id,
                type="note",
                status="completed",
                short_id=task_id,
            )
        task.note_pinned = body.pinned
        task.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
        session.add(task)
        session.commit()
    return PinNoteResponse(success=True, pinned=body.pinned)


def _copyable(relative: str) -> bool:
    """Materials and images travel with the copy; the note file itself is rewritten under its new title."""
    if (
        basename(relative) in _NOT_COPIED_FILES
        or _is_auxiliary_note_file(basename(relative))
        or relative.startswith(_NOT_COPIED_PREFIXES)
    ):
        return False
    return dirname(relative) != "" or not _is_note_file(relative)


def _copy_task_files(username: str, source_id: str, new_id: str, files: list[str], written: list[str]) -> None:
    """Copy the task's files, recording each written relative path in `written`; raises on the first failure."""
    source_dir = _task_folder(username, source_id)
    new_dir = _task_folder(username, new_id)
    for relative in files:
        data = UniversalFileHandler.read_bytes(os.path.join(source_dir, relative))
        if data is None:
            raise RuntimeError(f"Could not read {relative}")
        if not UniversalFileHandler.write_bytes(os.path.join(new_dir, relative), data, require_s3_sync=True):
            raise RuntimeError(f"Could not write {relative}")
        written.append(relative)


def _discard_copy(username: str, new_id: str, written: list[str]) -> None:
    """Best-effort removal of a partially written copy."""
    from app.notes.search_index import delete_note, sync_projection

    new_dir = _task_folder(username, new_id)
    for relative in [*written, ".note_version"]:
        UniversalFileHandler.remove(os.path.join(new_dir, relative))
    sync_projection(delete_note, username, new_id)


def _cleanup_failed_copy(current_user: CurrentUser, new_id: str, written: list[str]) -> None:
    try:
        _discard_copy(current_user.username, new_id, written)
    except Exception:
        logger.warning("Could not remove the partial copy %s", new_id, exc_info=True)
    try:
        from app.learning.knowledge_backend import get_suggestion_store

        get_suggestion_store().delete_scan(current_user.clerk_user_id, new_id)
    except Exception:
        logger.warning("Could not remove the scan for partial copy %s", new_id, exc_info=True)


def _register_copy(current_user: CurrentUser, new_id: str, source_id: str, title: str, source: dict) -> None:
    if _data_api_runtime():
        data_api_tasks.create_copied_task(
            task_id=new_id,
            clerk_user_id=current_user.clerk_user_id,
            folder_id=source["folder_id"],
            course_id=source["course_id"],
            display_name=title,
            source_task_id=source_id,
        )
        return
    with Session(engine) as session:
        session.add(
            TaskJob(
                id=new_id,
                clerk_user_id=current_user.clerk_user_id,
                type="note",
                status="completed",
                short_id=new_id,
                display_name=title,
                folder_id=source["folder_id"],
                course_id=source["course_id"],
                note_sort_order=0,
                result={"duplicated_from": source_id},
            )
        )
        session.commit()


@router.post("/task/{task_id}/duplicate", response_model=NoteItem, status_code=201)
def duplicate_note(
    task_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> NoteItem:
    """Copy a note, its materials and images into a new note titled "<title> (copy)".

    The copy lives in the same folder and course, gets its own search index entry, and starts at
    note version 1. A failure part-way removes everything written so far.
    """
    from app.learning.suggestion_tasks import disable_suggestions, suggestions_enabled

    _validated_task_id(task_id)
    username = current_user.username
    files = _task_files(username, task_id)
    source = _owned_metadata(current_user, task_id, files)
    try:
        current = note_store.read_current_note(username, task_id)
    except NamedLockTimeout as exc:
        logger.warning("Timed out waiting for note lock while duplicating note %s", task_id)
        raise HTTPException(
            status_code=503,
            detail="Another save is in progress for this note; retry shortly",
            headers={"Retry-After": "1"},
        ) from exc
    if current is None:
        raise HTTPException(status_code=404, detail="Note not found")
    source_file, content = current.file_name, current.content

    note_type = _get_note_type(source_file)
    stem, extension = os.path.splitext(source_file)
    default_name = source_file == "note.md"
    if default_name:
        stem = _title_prefix(extract_heading(content), max_chars=50) or stem
    new_file_name = _sanitize_note_filename(stem, suffix=COPY_SUFFIX, extension=extension.lower())
    title = os.path.splitext(new_file_name)[0]
    retitle = note_type == "markdown" and not default_name
    new_content = _update_markdown_title(content, title) if retitle else content
    new_id = f"copy-{uuid4().hex[:12]}"
    copied = [name for name in files if _copyable(name)]

    written: list[str] = []
    try:
        _copy_task_files(username, task_id, new_id, copied, written)
        if not suggestions_enabled(current_user.clerk_user_id, task_id):
            disable_suggestions(current_user.clerk_user_id, new_id)
        written.append(new_file_name)
        save_imported_note(username, new_id, new_file_name, new_content)
        _register_copy(current_user, new_id, task_id, title, source)
    except NamedLockTimeout as exc:
        logger.warning("Timed out waiting for note lock while duplicating note %s", task_id)
        _cleanup_failed_copy(current_user, new_id, written)
        raise HTTPException(
            status_code=503,
            detail="Another save is in progress for this note; retry shortly",
            headers={"Retry-After": "1"},
        ) from exc
    except Exception as exc:
        capture_error(exc, context="note-duplicate")
        logger.error("Failed to duplicate note %s: %s", task_id, exc)
        _cleanup_failed_copy(current_user, new_id, written)
        raise HTTPException(status_code=500, detail="Failed to duplicate note") from exc

    return NoteItem(
        task_id=new_id,
        file_name=new_file_name,
        mtime=datetime.now(timezone.utc).timestamp(),
        size=len(new_content.encode("utf-8")),
        display_name=title,
        note_type=note_type,
        folder_id=source["folder_id"],
        course_id=source["course_id"],
    )


BATCH_TIME_BUDGET_SECONDS = 20.0
BATCH_SLICE_SIZE = 50
BATCH_MAX_ITEMS = 100
BATCH_FIELD_MAX_LENGTH = 256


class BatchRequest(BaseModel):
    task_ids: list[Annotated[str, Field(max_length=BATCH_FIELD_MAX_LENGTH)]] = Field(
        min_length=1, max_length=BATCH_MAX_ITEMS
    )
    action: Literal["move_folder", "move_course", "delete", "restore"]
    target_id: str | None = Field(default=None, max_length=BATCH_FIELD_MAX_LENGTH)


class BatchResult(BaseModel):
    task_id: str
    ok: bool
    changed: bool | None = None
    error: Literal["not_found", "failed"] | None = None
    retryable: bool | None = None


def _foreign_task_ids(
    current_user: CurrentUser, task_ids: list[str], *, shared_task_ids: set[str] | None = None
) -> set[str]:
    """Accepted note ids whose task row belongs to another account."""
    excluded = shared_task_ids or set()
    checked = [task_id for task_id in task_ids if task_id not in excluded]
    if not checked:
        return set()
    if _data_api_runtime():
        rows = data_api_tasks.get_tasks(checked)
        return {
            task_id
            for task_id, row in rows.items()
            if row["clerk_user_id"] != current_user.clerk_user_id
        }
    with Session(engine) as session:
        task_rows = session.exec(
            select(TaskJob.id, TaskJob.clerk_user_id).where(TaskJob.id.in_(checked))  # type: ignore[attr-defined]
        ).all()
    return {task_id for task_id, owner in task_rows if owner != current_user.clerk_user_id}


def _inventory_note_file(files: set[str]) -> str:
    roots = sorted(name for name in files if "/" not in name and not name.startswith(".") and _is_note_file(name))
    markdown = [name for name in roots if _get_note_type(name) == "markdown"]
    return (markdown or roots or ["note.md"])[0]


def _move_notes(
    current_user: CurrentUser,
    action: str,
    target_id: str | None,
    folder_course_id: str | None,
    task_ids: list[str],
) -> None:
    if _data_api_runtime():
        if action == "move_folder":
            updated = data_api_tasks.set_folder_many(
                task_ids, current_user.clerk_user_id, target_id, folder_course_id
            )
        else:
            updated = data_api_tasks.set_course_many(task_ids, current_user.clerk_user_id, target_id)
        if updated != len(task_ids):
            raise RuntimeError("Batch note move updated fewer notes than requested")
        return
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    with Session(engine) as session:
        tasks = session.exec(
            select(TaskJob).where(TaskJob.id.in_(task_ids))  # type: ignore[attr-defined]
        ).all()
        by_id = {task.id: task for task in tasks}
        for task_id in task_ids:
            task = by_id.get(task_id)
            if task is None:
                if session.get(TaskJob, task_id) is not None:
                    raise RuntimeError("Batch note move found a task owned by another account")
                task = TaskJob(
                    id=task_id,
                    clerk_user_id=current_user.clerk_user_id,
                    type="note",
                    status="completed",
                    short_id=task_id,
                )
            if task.clerk_user_id != current_user.clerk_user_id:
                raise RuntimeError("Batch note move found a task owned by another account")
            if action == "move_folder":
                task.folder_id = target_id
                if target_id is not None:
                    task.course_id = folder_course_id
            else:
                task.course_id = target_id
                task.folder_id = None
            task.updated_at = now
            session.add(task)
        session.commit()


def _process_slices(
    action: str,
    task_ids: list[str],
    deadline: float,
    process: Callable[[list[str]], None],
    results: dict[str, BatchResult],
) -> None:
    for start in range(0, len(task_ids), BATCH_SLICE_SIZE):
        slice_ids = task_ids[start : start + BATCH_SLICE_SIZE]
        if time.monotonic() >= deadline:
            for task_id in task_ids[start:]:
                results[task_id] = BatchResult(task_id=task_id, ok=False, error="failed", retryable=True)
            logger.warning(
                "Batch note action %s stopped at its time budget with %d tasks remaining",
                action,
                len(task_ids) - start,
                extra={
                    "event_domain": "notes",
                    "event_action": "batch_notes",
                    "event_outcome": "time_budget",
                    "fields": {"action": action, "remaining": len(task_ids) - start},
                },
            )
            return
        try:
            process(slice_ids)
        except Exception as exc:
            capture_error(exc, context="note-batch")
            logger.exception("Batch note action %s failed for tasks %s", action, slice_ids)
            for task_id in slice_ids:
                results[task_id] = BatchResult(task_id=task_id, ok=False, error="failed")


def _process_delete(
    current_user: CurrentUser, task_ids: list[str], deadline: float, results: dict[str, BatchResult]
) -> None:
    def trash_slice(slice_ids: list[str]) -> None:
        newly, already = trash.trash_notes(current_user.username, current_user.clerk_user_id, slice_ids)
        for task_id in slice_ids:
            if task_id in newly:
                results[task_id] = BatchResult(task_id=task_id, ok=True, changed=True)
            elif task_id in already:
                results[task_id] = BatchResult(task_id=task_id, ok=True, changed=False)
            else:
                results[task_id] = BatchResult(task_id=task_id, ok=False, error="not_found")

    _process_slices("delete", task_ids, deadline, trash_slice, results)


def _process_restore(
    current_user: CurrentUser,
    task_ids: list[str],
    file_names: dict[str, str],
    deadline: float,
    results: dict[str, BatchResult],
) -> None:
    def restore_slice(slice_ids: list[str]) -> None:
        _, still_trashed = trash.restore_notes(current_user, slice_ids, file_names)
        for task_id in slice_ids:
            if task_id in still_trashed:
                results[task_id] = BatchResult(task_id=task_id, ok=False, error="not_found")
            else:
                results[task_id] = BatchResult(task_id=task_id, ok=True)

    _process_slices("restore", task_ids, deadline, restore_slice, results)


def _process_move(
    current_user: CurrentUser,
    action: str,
    target_id: str | None,
    folder_course_id: str | None,
    task_ids: list[str],
    deadline: float,
    results: dict[str, BatchResult],
) -> None:
    if not task_ids:
        return
    try:
        trashed = get_trash_store().trashed_note_ids(current_user.clerk_user_id, task_ids)
    except Exception as exc:
        capture_error(exc, context="note-batch")
        logger.exception("Batch note action %s could not read trash state for tasks %s", action, task_ids)
        for task_id in task_ids:
            results[task_id] = BatchResult(task_id=task_id, ok=False, error="failed")
        return
    for task_id in trashed:
        results[task_id] = BatchResult(task_id=task_id, ok=False, error="not_found")
    live = [task_id for task_id in task_ids if task_id not in trashed]

    def move_slice(slice_ids: list[str]) -> None:
        _move_notes(current_user, action, target_id, folder_course_id, slice_ids)
        for task_id in slice_ids:
            results[task_id] = BatchResult(task_id=task_id, ok=True)

    _process_slices(action, live, deadline, move_slice, results)


@router.post("/batch", response_model_exclude_none=True)
def batch_notes(body: BatchRequest, current_user: CurrentUser = Depends(get_current_user)) -> dict[str, list[BatchResult]]:
    """Validate the target once, then apply the action in set-based slices within a time budget."""
    from app.document_parsing.unfinished_folders import has_finished_note, task_folder_inventory

    deadline = time.monotonic() + BATCH_TIME_BUDGET_SECONDS
    folder_course_id: str | None = None
    if body.action == "move_folder":
        folder_course_id = require_owned_folder(current_user, body.target_id)
    elif body.action == "move_course":
        require_owned_course(current_user, body.target_id)

    inventory = task_folder_inventory(current_user.username)
    papers = paper_document_ids(current_user.username)
    results: dict[str, BatchResult] = {}
    accepted: list[str] = []
    accepted_files: dict[str, set[str]] = {}
    for task_id in dict.fromkeys(body.task_ids):
        try:
            _validated_task_id(task_id)
        except HTTPException:
            results[task_id] = BatchResult(task_id=task_id, ok=False, error="not_found")
            continue
        files = inventory.get(task_id, set())
        if task_id in papers or not has_finished_note(files):
            results[task_id] = BatchResult(task_id=task_id, ok=False, error="not_found")
            continue
        accepted.append(task_id)
        accepted_files[task_id] = files

    # The welcome folder name is shared by every user; delete and restore act on the caller's
    # own directory and (clerk_user_id, task_id) trash row, while moves still require their own row.
    shared_task_ids = (
        {WelcomeNoteService.WELCOME_FOLDER_NAME} if body.action in ("delete", "restore") else set()
    )
    foreign = _foreign_task_ids(current_user, accepted, shared_task_ids=shared_task_ids)
    for task_id in foreign:
        results[task_id] = BatchResult(task_id=task_id, ok=False, error="not_found")
    eligible = [task_id for task_id in accepted if task_id not in foreign]

    if body.action == "delete":
        _process_delete(current_user, eligible, deadline, results)
    elif body.action == "restore":
        file_names = {task_id: _inventory_note_file(accepted_files[task_id]) for task_id in eligible}
        _process_restore(current_user, eligible, file_names, deadline, results)
    else:
        _process_move(
            current_user, body.action, body.target_id, folder_course_id, eligible, deadline, results
        )

    return {"results": [results[task_id] for task_id in dict.fromkeys(body.task_ids)]}
