"""
Notes API router for serving and managing HTML and Markdown note files.

Supports both legacy HTML notes and new Markdown-first workflow where:
- Backend generates note.md
- Frontend renders Markdown to HTML in real-time
- Download packages both formats with images

This module contains listing/search endpoints and aggregates
sub-routers for CRUD and export operations.
"""

import os
from datetime import datetime, timezone

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import APIRouter, Depends, HTTPException
from sqlmodel import Session, col, select

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import TaskJob
from app.notes import search_backfill, trash
from app.notes.course_routes import router as course_router
from app.notes.crud_routes import router as crud_router
from app.notes.export_routes import (
    router as export_router,
)
from app.notes.export_routes import (
    static_router as export_static_router,
)
from app.notes.folder_routes import router as folder_router
from app.notes.highlight_routes import router as highlight_router
from app.notes.history_routes import router as history_router
from app.notes.note_helpers import (
    NoteItem,
    _build_note_item,
    _is_note_file,
    _use_object_storage,
)
from app.notes.operation_routes import router as operation_router
from app.notes.search_routes import router as search_router
from app.notes.share_routes import router as share_router
from app.notes.trash_routes import router as trash_router
from app.notes.video_routes import router as video_router
from app.persistence import task_jobs as data_api_tasks
from app.persistence.legacy_namespace import find_claimed_legacy_namespace
from app.shared.document_ownership import DocumentOwnershipStorageError, paper_document_ids
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_tasks_dir, is_task_folder_name
from app.shared.user_paths import task_storage_prefixes as _note_s3_prefix_candidates

logger = get_logger(__name__)
router = APIRouter()
router.include_router(trash_router)

# Include sub-routers
router.include_router(crud_router)
router.include_router(export_static_router)
router.include_router(export_router)
router.include_router(video_router)
router.include_router(folder_router)
router.include_router(operation_router)
router.include_router(course_router)
router.include_router(share_router)
router.include_router(search_router)
router.include_router(history_router)
router.include_router(highlight_router)


def _epoch_seconds(value: object) -> float | None:
    """Epoch seconds of a task row's naive-UTC `created_at` (a datetime or its Data API string form)."""
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.replace(" ", "T"))
        except ValueError:
            return None
    if not isinstance(value, datetime):
        return None
    return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).timestamp()


_PERMISSION_ERROR_CODES = frozenset({"AccessDenied", "403"})


def _is_permission_error(exc: ClientError) -> bool:
    """Whether S3 refused the caller's identity, so an optional source can be skipped."""
    return str(exc.response.get("Error", {}).get("Code", "")) in _PERMISSION_ERROR_CODES


def _list_notes_from_s3(
    username: str,
    *,
    bucket_name: str | None = None,
    region_name: str | None = None,
) -> list[NoteItem]:
    """List HTML and Markdown notes from S3 storage.

    Uses new path structure: users/{username}/tasks/{task_id}/{file_name}
    """
    s3 = S3Service(bucket_name=bucket_name, region_name=region_name)
    prefixes = _note_s3_prefix_candidates(username)

    seen_tasks: dict[str, NoteItem] = {}  # Track best note per task
    seen_keys: set[str] = set()

    for prefix in prefixes:
        # Strict listing: `list_files` turns a ClientError into [], and a cold search
        # index would then backfill zero notes and mark itself ready forever.
        for obj in s3.list_files_strict(prefix=prefix):
            key = obj.get("name") or ""
            if not key or key in seen_keys:
                continue
            seen_keys.add(key)

            task_and_file = _extract_task_and_file_from_s3_key(username, key)
            if not task_and_file:
                continue
            task_id, file_name = task_and_file
            # Notes live at the task root; nested files are chapter drafts (note_parts/).
            if "/" in file_name or not _is_note_file(file_name):
                continue

            note_item = _build_note_item(username, task_id, file_name, s3_obj=obj)

            # Prefer markdown over html for same task (new workflow)
            existing = seen_tasks.get(task_id)
            if existing is None or (note_item.note_type == "markdown" and existing.note_type == "html"):
                seen_tasks[task_id] = note_item

    return list(seen_tasks.values())


def _extract_task_and_file_from_s3_key(username: str, key: str) -> tuple[str, str] | None:
    """Extract the exact task segment under an account root."""
    for prefix in _note_s3_prefix_candidates(username):
        if key.startswith(prefix):
            task_id, separator, file_name = key[len(prefix):].partition("/")
            if separator and is_task_folder_name(task_id):
                return task_id, file_name
    return None


def _list_notes_from_local(username: str) -> list[NoteItem]:
    """List HTML and Markdown notes from local storage.

    New path structure: backend/data/users/{username}/tasks/{task_id}/{file_name}
    """
    task_base_dir = get_user_tasks_dir(username)
    if not os.path.exists(task_base_dir):
        logger.info(f"Task base dir not exists: {task_base_dir}")
        return []

    seen_tasks: dict[str, NoteItem] = {}  # Track best note per task

    for task_id in os.listdir(task_base_dir):
        task_dir = os.path.join(task_base_dir, task_id)
        if not is_task_folder_name(task_id) or os.path.islink(task_dir) or not os.path.isdir(task_dir):
            continue

        try:
            # Files are directly in the task directory
            for file_name in os.listdir(task_dir):
                if not _is_note_file(file_name):
                    continue

                file_path = os.path.join(task_dir, file_name)
                if os.path.islink(file_path) or not os.path.isfile(file_path):
                    continue

                note_item = _build_note_item(username, task_id, file_name)

                # Prefer markdown over html for same task (new workflow)
                existing = seen_tasks.get(task_id)
                if existing is None or (note_item.note_type == "markdown" and existing.note_type == "html"):
                    seen_tasks[task_id] = note_item
        except OSError:
            continue

    return list(seen_tasks.values())


@router.get("/chat-note-ids")
def list_chat_note_ids(current_user: CurrentUser = Depends(get_current_user)) -> dict[str, str | None]:
    """Resolve browser Chat history and draft keys with the same inventory as stored conversations."""
    from app.notes.chat_identity import chat_note_ids

    try:
        return chat_note_ids(current_user.username, current_user.clerk_user_id)
    except Exception as exc:
        logger.exception("Chat note identity lookup failed")
        raise HTTPException(status_code=503, detail="Could not resolve chat note IDs") from exc


@router.get("/list", response_model=list[NoteItem])
def list_notes(
    current_user: CurrentUser = Depends(get_current_user),
) -> list[NoteItem]:
    """List the user's notes; see `list_user_notes`."""
    notes = list_user_notes(current_user)
    search_backfill.attach_headings(current_user, notes)
    return notes


def list_user_notes(current_user: CurrentUser) -> list[NoteItem]:
    """
    List all note files (HTML and Markdown) in the user's task directories.

    For each task, prefers Markdown over HTML (new workflow).
    Enriches each note with folder_id and course_id from the database, drops notes in the
    trash, and shows notes of a trashed folder or course as unfiled / uncategorized.

    Returns:
        List of NoteItem with note_type indicating "html" or "markdown"
    """
    username = current_user.username
    try:
        use_s3 = _use_object_storage()
        logger.info(f"Using {'S3' if use_s3 else 'local'} storage for listing notes")
        if use_s3:
            results = _list_notes_from_s3(username)
            if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
                legacy = find_claimed_legacy_namespace(current_user.clerk_user_id)
                if legacy and settings.S3_LEGACY_BUCKET_NAME:
                    seen = {note.task_id for note in results}
                    try:
                        legacy_notes = _list_notes_from_s3(
                            legacy.owner_key,
                            bucket_name=settings.S3_LEGACY_BUCKET_NAME,
                            region_name=settings.S3_LEGACY_REGION,
                        )
                    except ClientError as exc:
                        if not _is_permission_error(exc):
                            raise
                        # The claimed legacy namespace is optional; a permission boundary on
                        # it hides those notes instead of failing the user's own listing.
                        logger.warning(
                            "Legacy note namespace listing denied; skipped",
                            exc_info=True,
                            extra={"event_domain": "notes", "event_action": "note_list", "event_outcome": "skipped"},
                        )
                        legacy_notes = []
                    results.extend(note for note in legacy_notes if note.task_id not in seen)
        else:
            results = _list_notes_from_local(username)

        paper_ids = paper_document_ids(username)
        if paper_ids:
            results = [note for note in results if note.task_id not in paper_ids]

        # Restore organization from the authoritative metadata backend on every read.
        if results and settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
            task_data_api = {
                task["id"]: task
                for task in data_api_tasks.list_tasks(current_user.clerk_user_id)
            }
            for note in results:
                metadata = task_data_api.get(note.task_id)
                if metadata:
                    note.folder_id = metadata.get("folder_id")
                    note.course_id = metadata.get("course_id")
                    note.sort_order = metadata.get("note_sort_order") or 0
                    note.pinned = bool(metadata.get("note_pinned"))
                    note.created_at = _epoch_seconds(metadata.get("created_at"))
                    note.shared_source_task_id = metadata.get("shared_source_task_id")
        elif results:
            task_ids = [r.task_id for r in results]
            with Session(engine) as session:
                tasks = session.exec(
                    select(TaskJob).where(
                        TaskJob.clerk_user_id == current_user.clerk_user_id,
                        col(TaskJob.id).in_(task_ids),
                    )
                ).all()
                task_data = {
                    t.id: (t.folder_id, t.note_sort_order, t.shared_source_task_id, t.course_id, t.note_pinned, t.created_at)
                    for t in tasks
                }
                for note in results:
                    data = task_data.get(note.task_id)
                    if data:
                        note.folder_id = data[0]
                        note.sort_order = data[1]
                        note.shared_source_task_id = data[2]
                        note.course_id = data[3]
                        note.pinned = data[4]
                        note.created_at = _epoch_seconds(data[5])

        results = trash.visible_notes(current_user, results)

        # Sort by sort_order first (0 = unsorted → fall back to mtime desc)
        results.sort(key=lambda x: (x.sort_order, -x.mtime))
        logger.info(f"Found {len(results)} notes (html/markdown)")
        return results
    except DocumentOwnershipStorageError:
        raise
    except (ClientError, BotoCoreError) as err:
        raise StorageReadError("Could not list your notes; try again later") from err
    except Exception as err:
        raise HTTPException(status_code=500, detail="Failed to list notes") from err
