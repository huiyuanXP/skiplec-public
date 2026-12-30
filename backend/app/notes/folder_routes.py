"""
Folder CRUD routes for organizing notes into single-level folders.

Endpoints:
  GET    /folders/              List all folders for the current user
  POST   /folders/              Create a new folder
  PATCH  /folders/{folder_id}   Update folder (name, sort_order, is_collapsed)
  DELETE /folders/{folder_id}   Move the folder to the trash (its notes show as unfiled until it is restored or purged)
  PATCH  /task/{task_id}/folder Move a note into or out of a folder
"""

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlmodel import Session, col, select

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import NoteFolder, TaskJob
from app.notes import trash
from app.notes.course_routes import require_owned_course
from app.notes.placement import place_note
from app.persistence import note_folders as data_api_folders
from app.persistence import task_jobs as data_api_tasks
from app.shared.document_ownership import paper_document_ids
from app.shared.logger import get_logger

logger = get_logger(__name__)
router = APIRouter(route_class=trash.NoteRoute)


# --- Request / Response models ---


class CreateFolderRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=256)
    sort_order: int = 0
    course_id: str | None = None  # null = uncategorized


class UpdateFolderRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=256)
    sort_order: int | None = None
    is_collapsed: bool | None = None


class FolderResponse(BaseModel):
    id: str
    name: str
    sort_order: int
    is_collapsed: bool
    course_id: str | None = None
    created_at: str
    updated_at: str


class MoveFolderRequest(BaseModel):
    folder_id: str | None = None  # null = move to top-level (unfiled)


class ReorderNotesRequest(BaseModel):
    """Ordered list of task IDs. Position in the list determines sort_order."""
    task_ids: list[str]


# --- Endpoints ---


@router.get("/folders/", response_model=list[FolderResponse])
def list_folders(
    current_user: CurrentUser = Depends(get_current_user),
) -> list[FolderResponse]:
    """List the current user's folders ordered by sort_order; a trashed course reads as uncategorized."""
    if _data_api_runtime():
        responses = [
            _data_api_folder_to_response(folder)
            for folder in data_api_folders.list_folders(current_user.clerk_user_id)
        ]
    else:
        with Session(engine) as session:
            folders = session.exec(
                select(NoteFolder)
                .where(
                    NoteFolder.clerk_user_id == current_user.clerk_user_id,
                    NoteFolder.kind == "note",
                    col(NoteFolder.deleted_at).is_(None),
                )
                .order_by(NoteFolder.sort_order, NoteFolder.created_at)
            ).all()
            responses = [_folder_to_response(f) for f in folders]
    return trash.visible_folders(current_user, responses)


@router.post("/folders/", response_model=FolderResponse, status_code=201)
def create_folder(
    body: CreateFolderRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> FolderResponse:
    """Create a new folder, optionally inside one of the user's courses."""
    require_owned_course(current_user, body.course_id)
    if _data_api_runtime():
        folder = data_api_folders.create_folder(
            current_user.clerk_user_id,
            body.name,
            body.sort_order,
            body.course_id,
        )
        return _data_api_folder_to_response(folder)
    folder = NoteFolder(
        clerk_user_id=current_user.clerk_user_id,
        name=body.name,
        sort_order=body.sort_order,
        course_id=body.course_id,
    )
    with Session(engine) as session:
        session.add(folder)
        session.commit()
        session.refresh(folder)
        return _folder_to_response(folder)


@router.patch("/folders/{folder_id}", response_model=FolderResponse)
def update_folder(
    folder_id: str,
    body: UpdateFolderRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> FolderResponse:
    """Update folder name, sort_order, or collapsed state."""
    if _data_api_runtime():
        folder = data_api_folders.update_folder(
            current_user.clerk_user_id,
            folder_id,
            name=body.name,
            sort_order=body.sort_order,
            is_collapsed=body.is_collapsed,
        )
        if folder is None:
            raise HTTPException(status_code=404, detail="Folder not found")
        return _data_api_folder_to_response(folder)
    with Session(engine) as session:
        folder = session.exec(
            select(NoteFolder).where(
                NoteFolder.id == folder_id,
                NoteFolder.clerk_user_id == current_user.clerk_user_id,
                NoteFolder.kind == "note",
                col(NoteFolder.deleted_at).is_(None),
            )
        ).first()
        if not folder:
            raise HTTPException(status_code=404, detail="Folder not found")

        if body.name is not None:
            folder.name = body.name
        if body.sort_order is not None:
            folder.sort_order = body.sort_order
        if body.is_collapsed is not None:
            folder.is_collapsed = body.is_collapsed

        folder.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
        session.add(folder)
        session.commit()
        session.refresh(folder)
        return _folder_to_response(folder)


@router.delete("/folders/{folder_id}")
def delete_folder(
    folder_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> dict:
    """Move a folder to the trash. Its notes keep their membership and show as unfiled meanwhile."""
    if not trash.trash_container(current_user.clerk_user_id, "folder", folder_id):
        raise HTTPException(status_code=404, detail="Folder not found")
    return {"success": True}


@router.patch("/task/{task_id}/folder")
def move_note_to_folder(
    task_id: str,
    body: MoveFolderRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> dict:
    """Moving a note out of its folder keeps its course."""
    place_note(current_user, task_id, action="folder", folder_id=body.folder_id)
    return {"success": True}


@router.patch("/reorder-notes")
def reorder_notes(
    body: ReorderNotesRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> dict:
    """Batch-update note_sort_order for a list of tasks.

    The position of each task_id in the list becomes its sort_order value.
    Tasks not found in the DB are created as minimal "note" rows so
    order can persist for S3-only notes without task_jobs records.
    """
    paper_ids = paper_document_ids(current_user.username)
    if any(task_id in paper_ids for task_id in body.task_ids):
        raise HTTPException(status_code=404, detail="Note not found")
    if _data_api_runtime():
        for idx, task_id in enumerate(body.task_ids):
            _ensure_data_api_task(task_id, current_user.clerk_user_id)
            data_api_tasks.set_sort_order(task_id, current_user.clerk_user_id, idx)
        return {"success": True}
    with Session(engine) as session:
        tasks = session.exec(
            select(TaskJob).where(
                TaskJob.clerk_user_id == current_user.clerk_user_id,
                TaskJob.id.in_(body.task_ids),  # type: ignore[attr-defined]
            )
        ).all()
        task_map = {t.id: t for t in tasks}

        now = datetime.now(timezone.utc).replace(tzinfo=None)
        for idx, task_id in enumerate(body.task_ids):
            task = task_map.get(task_id)
            if not task:
                task = TaskJob(
                    id=task_id,
                    clerk_user_id=current_user.clerk_user_id,
                    type="note",
                    status="completed",
                    short_id=task_id,
                    note_sort_order=idx,
                    updated_at=now,
                )
                task_map[task_id] = task
            else:
                task.note_sort_order = idx
                task.updated_at = now
            session.add(task)

        session.commit()

    return {"success": True}


# --- Helpers ---


def _data_api_runtime() -> bool:
    return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"


def _ensure_data_api_task(task_id: str, clerk_user_id: str) -> None:
    if data_api_tasks.get_task(task_id) is None:
        data_api_tasks.create_task(
            task_id=task_id,
            clerk_user_id=clerk_user_id,
            task_type="note",
            model="",
            original_filename="",
            short_id=task_id,
        )


def _data_api_folder_to_response(folder) -> FolderResponse:
    created_at = folder.created_at
    updated_at = folder.updated_at
    return FolderResponse(
        id=folder.id,
        name=folder.name,
        sort_order=folder.sort_order,
        is_collapsed=folder.is_collapsed,
        course_id=folder.course_id,
        created_at=created_at.isoformat() if hasattr(created_at, "isoformat") else str(created_at or ""),
        updated_at=updated_at.isoformat() if hasattr(updated_at, "isoformat") else str(updated_at or ""),
    )


def _folder_to_response(folder: NoteFolder) -> FolderResponse:
    return FolderResponse(
        id=folder.id,
        name=folder.name,
        sort_order=folder.sort_order,
        is_collapsed=folder.is_collapsed,
        course_id=folder.course_id,
        created_at=folder.created_at.isoformat() if folder.created_at else "",
        updated_at=folder.updated_at.isoformat() if folder.updated_at else "",
    )
