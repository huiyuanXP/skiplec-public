"""Note version history: list snapshots, read one version and restore it.

Versions are the non-head ``note.final`` artifact versions (see ``app.notes.note_history``).
Every route is scoped to the authenticated user's task folder and passes through ``trash.NoteRoute``,
so trashed notes and uploaded papers answer 404 and another user's task id has no versions here.
"""

from __future__ import annotations

from datetime import UTC, datetime

from fastapi import APIRouter, Body, Depends, HTTPException, Query
from pydantic import BaseModel

from app.auth.dependencies import get_current_username
from app.core.errors import capture_error
from app.notes import note_store, trash
from app.notes.note_store import NoteVersionConflict, SnapshotFormatMismatch, SnapshotNotFound
from app.persistence.locking import NamedLockTimeout
from app.shared.logger import get_logger

logger = get_logger(__name__)
router = APIRouter(route_class=trash.NoteRoute)


class NoteVersionItem(BaseModel):
    id: str
    created_at: str
    source: str
    size: int
    note_file: str


class NoteHistoryResponse(BaseModel):
    versions: list[NoteVersionItem]
    has_more: bool = False
    next_offset: int | None = None


class NoteVersionResponse(NoteVersionItem):
    content: str


class RestoreNoteVersionRequest(BaseModel):
    version: int | None = None


class RestoreNoteVersionResponse(BaseModel):
    success: bool
    version: int
    content: str
    saved_at: str


def _validate_task_id(task_id: str) -> None:
    if (
        not task_id
        or task_id in {".", ".."}
        or ".." in task_id
        or "/" in task_id
        or "\\" in task_id
        or "\x00" in task_id
    ):
        raise HTTPException(status_code=400, detail="Invalid task ID")


def _validate_version_id(version_id: str) -> None:
    if not version_id or ".." in version_id or "/" in version_id or "\\" in version_id or "\x00" in version_id:
        raise HTTPException(status_code=400, detail="Invalid version id")


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _item(snapshot: note_store.Snapshot | note_store.SnapshotContent) -> NoteVersionItem:
    return NoteVersionItem(
        id=snapshot.id,
        created_at=_iso(snapshot.created_at),
        source=snapshot.source,
        size=snapshot.size,
        note_file=snapshot.note_file,
    )


@router.get("/task/{task_id}/history", response_model=NoteHistoryResponse)
def list_note_history(
    task_id: str,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    username: str = Depends(get_current_username),
) -> NoteHistoryResponse:
    _validate_task_id(task_id)
    try:
        if not note_store.task_exists(username, task_id):
            raise HTTPException(status_code=404, detail="Note not found")
        snapshots = note_store.list_snapshots(username, task_id, limit=limit + 1, offset=offset)
    except HTTPException:
        raise
    except Exception as exc:
        capture_error(exc, context="note-history-list")
        logger.error("Failed to list note history for task %s: %s", task_id, exc)
        raise HTTPException(status_code=503, detail="Version history is temporarily unavailable") from exc
    has_more = len(snapshots) > limit
    page = snapshots[:limit]
    return NoteHistoryResponse(
        versions=[_item(snapshot) for snapshot in page],
        has_more=has_more,
        next_offset=offset + limit if has_more else None,
    )


@router.get("/task/{task_id}/history/{version_id}", response_model=NoteVersionResponse)
def get_note_version(
    task_id: str,
    version_id: str,
    username: str = Depends(get_current_username),
) -> NoteVersionResponse:
    _validate_task_id(task_id)
    _validate_version_id(version_id)
    try:
        snapshot = note_store.read_snapshot(username, task_id, version_id)
    except Exception as exc:
        capture_error(exc, context="note-history-read")
        logger.error("Failed to read note version %s for task %s: %s", version_id, task_id, exc)
        raise HTTPException(status_code=503, detail="Version history is temporarily unavailable") from exc
    if snapshot is None:
        raise HTTPException(status_code=404, detail="Version not found")
    return NoteVersionResponse(**_item(snapshot).model_dump(), content=snapshot.content)


@router.post("/task/{task_id}/history/{version_id}/restore", response_model=RestoreNoteVersionResponse)
def restore_note_version(
    task_id: str,
    version_id: str,
    request: RestoreNoteVersionRequest | None = Body(default=None),
    username: str = Depends(get_current_username),
) -> RestoreNoteVersionResponse:
    _validate_task_id(task_id)
    _validate_version_id(version_id)
    expected_version = request.version if request is not None else None
    try:
        restored = note_store.restore_snapshot(
            username, task_id, version_id, expected_version=expected_version
        )
    except NoteVersionConflict as exc:
        raise HTTPException(
            status_code=409,
            detail=f"Version conflict: your version {expected_version} does not match server version {exc.server_version}",
            headers={"X-Server-Version": str(exc.server_version)},
        ) from exc
    except SnapshotNotFound as exc:
        raise HTTPException(status_code=404, detail="Version not found") from exc
    except SnapshotFormatMismatch as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except NamedLockTimeout as exc:
        logger.warning("Timed out waiting for note lock restoring task %s", task_id)
        raise HTTPException(
            status_code=503,
            detail="Another save is in progress for this note; retry the restore shortly",
            headers={"Retry-After": "1"},
        ) from exc
    except Exception as exc:
        capture_error(exc, context="note-history-restore")
        logger.error("Failed to restore note version %s for task %s: %s", version_id, task_id, exc)
        raise HTTPException(status_code=500, detail="Failed to restore note version") from exc
    return RestoreNoteVersionResponse(
        success=True,
        version=restored.version,
        content=restored.content,
        saved_at=_iso(restored.saved_at),
    )
