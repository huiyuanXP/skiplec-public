"""
Trash routes: list, restore and permanently delete items.

Endpoints (under /api/html_notes):
  GET    /trash/                      The user's trash within the retention window
  POST   /trash/{kind}/{id}/restore   Restore one item (404 when it is not in the user's trash,
                                      409 when a relation no longer fits or the material's target
                                      name is taken; source materials accept an optional JSON
                                      body {"name": "..."} to restore under a new name)
  DELETE /trash/{kind}/{id}           Delete one trashed item for good; a note is claimed and
                                     swept in the background, so a failed sweep still answers
                                     success and the scheduled purge retries it
  DELETE /trash/                      Empty the trash the same way

Listing and restoring also purge the caller's newly expired items in the background. Repeating the
sweep of a claimed note belongs to the scheduled purge.
"""

from __future__ import annotations

from fastapi import APIRouter, BackgroundTasks, Body, Depends, HTTPException
from pydantic import BaseModel, Field

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.errors import capture_error
from app.kernel.artifacts import FileArtifactError
from app.kernel.trash_registry import UnknownTrashKind, require_trash_kind
from app.notes import trash
from app.notes.trash_kinds import register_builtin_trash_kinds
from app.notes.trash_store import Kind
from app.shared.logger import get_logger

logger = get_logger(__name__)
router = APIRouter()
register_builtin_trash_kinds()


def _valid_kind(kind: str) -> str:
    try:
        require_trash_kind(kind)
    except UnknownTrashKind:
        raise HTTPException(status_code=422, detail="Unknown trash kind") from None
    return kind


class TrashEntryResponse(BaseModel):
    kind: Kind
    id: str
    name: str
    deleted_at: str
    expires_at: str
    days_left: int


class TrashActionResponse(BaseModel):
    success: bool
    purged: int | None = None


class RestoreRequest(BaseModel):
    name: str | None = Field(default=None, max_length=255)


def _purge_expired_in_background(clerk_user_id: str) -> None:
    try:
        trash.purge_expired(clerk_user_id)
    except Exception as exc:
        capture_error(exc, context="trash-purge-user")
        logger.error("Trash purge for user failed: %s", exc)


@router.get("/trash/", response_model=list[TrashEntryResponse])
def list_trash(
    background_tasks: BackgroundTasks,
    current_user: CurrentUser = Depends(get_current_user),
) -> list[TrashEntryResponse]:
    background_tasks.add_task(_purge_expired_in_background, current_user.clerk_user_id)
    return [
        TrashEntryResponse(
            kind=entry.kind,
            id=entry.id,
            name=entry.name,
            deleted_at=entry.deleted_at.isoformat(),
            expires_at=entry.expires_at.isoformat(),
            days_left=entry.days_left,
        )
        for entry in trash.list_trash(current_user)
    ]


@router.post("/trash/{kind}/{item_id}/restore", response_model=TrashActionResponse)
def restore_item(
    kind: Kind,
    item_id: str,
    background_tasks: BackgroundTasks,
    body: RestoreRequest | None = Body(default=None),
    current_user: CurrentUser = Depends(get_current_user),
) -> TrashActionResponse:
    _valid_kind(kind)
    background_tasks.add_task(_purge_expired_in_background, current_user.clerk_user_id)
    if not trash.restore(current_user, kind, item_id, name=body.name if body else None):
        raise HTTPException(status_code=404, detail="Item not found in the trash")
    return TrashActionResponse(success=True)


@router.delete("/trash/{kind}/{item_id}", response_model=TrashActionResponse)
def delete_item_permanently(
    kind: Kind,
    item_id: str,
    background_tasks: BackgroundTasks,
    current_user: CurrentUser = Depends(get_current_user),
) -> TrashActionResponse:
    _valid_kind(kind)
    try:
        purged = trash.purge_item(current_user, kind, item_id)
    except HTTPException:
        raise
    except FileArtifactError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        capture_error(exc, context="trash-delete-permanently")
        logger.error("Permanent delete of %s %s failed: %s", kind, item_id, exc)
        raise HTTPException(status_code=500, detail="Failed to delete the item permanently") from exc
    if not purged:
        raise HTTPException(status_code=404, detail="Item not found in the trash")
    if kind == "note":
        background_tasks.add_task(
            trash.sweep_notes, current_user.username, current_user.clerk_user_id, [item_id]
        )
    return TrashActionResponse(success=True)


@router.delete("/trash/", response_model=TrashActionResponse)
def empty_trash(
    background_tasks: BackgroundTasks,
    current_user: CurrentUser = Depends(get_current_user),
) -> TrashActionResponse:
    try:
        purged, note_ids = trash.empty_trash(current_user)
    except HTTPException:
        raise
    except FileArtifactError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        capture_error(exc, context="trash-empty")
        logger.error("Emptying the trash failed: %s", exc)
        raise HTTPException(status_code=500, detail="Failed to empty the trash") from exc
    if note_ids:
        background_tasks.add_task(
            trash.sweep_notes, current_user.username, current_user.clerk_user_id, note_ids
        )
    return TrashActionResponse(success=True, purged=purged)
