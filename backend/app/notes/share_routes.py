"""
Routes for public note sharing.
"""

from __future__ import annotations

import secrets
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlmodel import Session, select

from app.auth import runtime as auth_runtime
from app.auth.database_errors import database_resuming
from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import NoteShare, NoteTrash, TaskJob
from app.notes import note_store, trash, trash_store
from app.notes.note_helpers import _get_note_type, _get_task_lock
from app.notes.note_store import NoteVersionConflict
from app.notes.share_helpers import (
    SHARED_FOLDER_NAME,
    attach_shared_pdf_file,
    build_imported_task,
    find_note_file,
    find_note_title,
    find_note_titles,
    generate_import_task_id,
    get_note_owner_username,
    imported_file_name,
    is_share_expired,
    rebuild_shared_media_references,
    sanitize_for_import,
    sanitize_note_display_name,
    sanitize_shared_html,
    sanitize_shared_markdown,
    save_imported_note,
    utc_now,
)
from app.persistence import note_folders as data_api_folders
from app.persistence import note_shares as data_api_note_shares
from app.persistence import task_jobs as data_api_tasks
from app.persistence.data_api import DataApiUnavailableError
from app.persistence.locking import NamedLockTimeout, active_transaction, named_lock
from app.shared.logger import get_logger
from app.shared.path_helper import build_s3_key

logger = get_logger(__name__)
router = APIRouter(route_class=trash.NoteRoute)


class ShareUpsertRequest(BaseModel):
    share_id: str | None = Field(None, min_length=1, max_length=64)
    duration_days: int = Field(..., ge=1, le=365)


class ShareDisableRequest(BaseModel):
    share_id: str | None = Field(None, min_length=1, max_length=64)


class ShareResponse(BaseModel):
    task_id: str
    title: str
    created_at: str
    visit_count: int
    last_visited_at: str | None
    share_id: str
    share_path: str
    is_active: bool
    is_revoked: bool
    expires_at: str | None = None


class SharedNoteResponse(BaseModel):
    share_id: str
    title: str
    note_type: str
    content: str
    expires_at: str | None = None
    owner_display_name: str | None = None


class SharedImportResponse(BaseModel):
    success: bool
    imported_task_id: str
    folder_name: str


class SharedRebuildResponse(BaseModel):
    success: bool
    restored_citations: int
    restored_media: int


class SharedPdfAttachmentRequest(BaseModel):
    s3_key: str = Field(..., min_length=1, max_length=1024)
    original_name: str = Field(..., min_length=1, max_length=255)


class SharedPdfAttachmentResponse(BaseModel):
    success: bool
    pdf_hash: str
    original_name: str
    hash_name: str
    restored_citations: int


def _data_api_runtime() -> bool:
    return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"


def _serialize_share(share: Any, title: str) -> ShareResponse:
    return ShareResponse(
        task_id=share.source_task_id,
        title=title,
        is_revoked=not share.is_active,
        created_at=share.created_at.isoformat() + "Z",
        visit_count=share.visit_count,
        last_visited_at=share.last_visited_at.isoformat() + "Z" if share.last_visited_at else None,
        share_id=share.token,
        share_path=f"/shared/{share.token}",
        is_active=share.is_active and not is_share_expired(share.expires_at),
        expires_at=share.expires_at.isoformat() + "Z" if share.expires_at else None,
    )


def _named_lock_timeout(context: str) -> HTTPException:
    logger.warning("Timed out waiting for note lock while %s", context)
    return HTTPException(
        status_code=503,
        detail="Another save is in progress for this note; retry shortly",
        headers={"Retry-After": "1"},
    )


def _require_active_share(session: Session, share_id: str) -> NoteShare:
    share = session.exec(select(NoteShare).where(NoteShare.token == share_id)).first()
    if not share or not share.is_active or is_share_expired(share.expires_at):
        raise HTTPException(status_code=404, detail="Shared note not found")
    return share


def _data_api_require_active_share(share_id: str) -> Any:
    try:
        share = data_api_note_shares.by_token(share_id)
    except DataApiUnavailableError as exc:
        # This lookup is the first share read and happens before any write, so the client can repeat the request.
        raise database_resuming() from exc
    if not share or not share.is_active or is_share_expired(share.expires_at):
        raise HTTPException(status_code=404, detail="Shared note not found")
    return share


def _query_shares(sql: str, **params: Any) -> list[data_api_note_shares.NoteShareRecord]:
    if _data_api_runtime():
        return data_api_note_shares.query_shares(sql, params)
    query_params = {**params, "now": utc_now()}
    active = active_transaction()
    if active is not None:
        rows = active.execute(text(sql), query_params)
        return [data_api_note_shares.record(dict(row._mapping)) for row in rows]
    with engine.begin() as connection:
        rows = connection.execute(text(sql), query_params)
        return [data_api_note_shares.record(dict(row._mapping)) for row in rows]


@router.get("/shares")
def list_shares(current_user: CurrentUser = Depends(get_current_user)) -> list[ShareResponse]:
    shares = _query_shares(data_api_note_shares.LIST_SQL, owner=current_user.clerk_user_id)
    if not shares:
        return []
    titles = find_note_titles(current_user.username, {s.source_task_id for s in shares})
    visible_ids = trash_store.get_trash_store().snapshot(current_user.clerk_user_id).visible_task_ids(titles)
    return [
        _serialize_share(s, titles[s.source_task_id])
        for s in shares
        if s.source_task_id in visible_ids
    ]


def _require_untrashed_source(share: Any, session: Session | None = None) -> None:
    """A share of a note in the trash is not readable or importable until the note is restored."""
    key = (share.owner_clerk_user_id, share.source_task_id)
    trashed = (
        session.get(NoteTrash, key) is not None
        if session is not None
        else trash_store.get_trash_store().is_note_trashed(*key)
    )
    if trashed:
        raise HTTPException(status_code=404, detail="Shared note not found")


def _revive_trashed_import(current_user: CurrentUser, imported_task_id: str) -> None:
    """Importing a share again brings back a copy the user had moved to the trash."""
    if trash_store.get_trash_store().is_note_trashed(current_user.clerk_user_id, imported_task_id) and not (
        trash.restore(current_user, "note", imported_task_id)
    ):
        raise HTTPException(status_code=409, detail="The earlier imported copy is being deleted; try again shortly")


def _data_api_owner_username(clerk_user_id: str) -> str | None:
    account = auth_runtime.get_account_store().get(settings.CLERK_ISSUER, clerk_user_id)
    return account.storage_owner_key if account else None


def _data_api_build_imported_task(
    *,
    clerk_user_id: str,
    username: str,
    source_task_id: str,
    title: str,
    file_name: str,
    content: str,
) -> str:
    """Create the imported-note task record in the Data API runtime.

    The note file itself is saved to object storage by ``save_imported_note``;
    this only persists the task metadata and the shared-folder mapping.
    """
    existing = data_api_tasks.find_by_shared_source(clerk_user_id, source_task_id)
    if existing is not None:
        return str(existing["id"])

    folders = data_api_folders.list_folders(clerk_user_id)
    shared_folder = next((folder for folder in folders if folder.name == SHARED_FOLDER_NAME), None)
    if shared_folder is None:
        next_order = max((folder.sort_order for folder in folders), default=-1) + 1
        shared_folder = data_api_folders.create_folder(clerk_user_id, SHARED_FOLDER_NAME, next_order)

    task_id = generate_import_task_id()
    save_imported_note(username, task_id, file_name, content)
    data_api_tasks.create_imported_task(
        task_id=task_id,
        clerk_user_id=clerk_user_id,
        folder_id=shared_folder.id,
        display_name=sanitize_note_display_name(title),
        shared_source_task_id=source_task_id,
    )
    return task_id


@router.get("/task/{task_id}/share", response_model=ShareResponse)
def get_share_status(
    task_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> ShareResponse:
    if _data_api_runtime():
        share: Any = data_api_note_shares.get_share(task_id)
    else:
        with Session(engine) as session:
            share = session.get(NoteShare, task_id)
    if not share or share.owner_clerk_user_id != current_user.clerk_user_id:
        raise HTTPException(status_code=404, detail="Share not found")
    title = find_note_title(current_user.username, task_id)
    if title is None:
        raise HTTPException(status_code=404, detail="Note not found")
    return _serialize_share(share, title)


@router.post("/task/{task_id}/share", response_model=ShareResponse)
def upsert_share(
    task_id: str,
    body: ShareUpsertRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> ShareResponse:
    try:
        with _get_task_lock(current_user.username, task_id), named_lock(
            f"note:{current_user.username}:{task_id}", timeout=note_store.NOTE_LOCK_TIMEOUT_SECONDS
        ):
            if trash_store.get_trash_store().is_note_trashed(current_user.clerk_user_id, task_id):
                raise HTTPException(status_code=404, detail="Note not found")
            title = find_note_title(current_user.username, task_id)
            if title is None:
                raise HTTPException(status_code=404, detail="Note not found")

            rows = _query_shares(
                data_api_note_shares.RENEW_SQL if body.share_id else data_api_note_shares.UPSERT_SQL,
                owner=current_user.clerk_user_id,
                task=task_id,
                token=body.share_id or secrets.token_urlsafe(32),
                days=body.duration_days,
            )
            if not rows:
                raise HTTPException(status_code=404, detail="Share not found")
    except NamedLockTimeout as exc:
        raise _named_lock_timeout(f"updating share for task {task_id}") from exc
    return _serialize_share(rows[0], title)


@router.delete("/task/{task_id}/share")
def disable_share(
    task_id: str,
    body: ShareDisableRequest | None = None,
    current_user: CurrentUser = Depends(get_current_user),
) -> dict[str, bool]:
    share_id = body.share_id if body else None
    if share_id is not None:
        rows = _query_shares(
            data_api_note_shares.REVOKE_SQL, owner=current_user.clerk_user_id, task=task_id, token=share_id,
        )
        if not rows:
            raise HTTPException(status_code=404, detail="Share not found")
        return {"success": True}

    if _data_api_runtime():
        share = data_api_note_shares.get_share(task_id)
        if not share or share.owner_clerk_user_id != current_user.clerk_user_id:
            raise HTTPException(status_code=404, detail="Share not found")
        data_api_note_shares.deactivate_share(task_id)
        return {"success": True}

    with Session(engine) as session:
        share = session.get(NoteShare, task_id)
        if not share or share.owner_clerk_user_id != current_user.clerk_user_id:
            raise HTTPException(status_code=404, detail="Share not found")

        share.is_active = False
        share.updated_at = utc_now()
        session.add(share)
        session.commit()

    return {"success": True}


@router.get("/shared/{share_id}", response_model=SharedNoteResponse)
def get_shared_note(share_id: str) -> SharedNoteResponse:
    if _data_api_runtime():
        share = _data_api_require_active_share(share_id)
        _require_untrashed_source(share)
        owner_username = _data_api_owner_username(share.owner_clerk_user_id)
        if not owner_username:
            raise HTTPException(status_code=404, detail="Shared note not found")

        note_data = find_note_file(owner_username, share.source_task_id)
        if note_data is None:
            raise HTTPException(status_code=404, detail="Shared note not found")

        file_name, note_type, content = note_data
        title = file_name.rsplit(".", 1)[0]
        sanitized = sanitize_shared_markdown(content) if note_type == "markdown" else sanitize_shared_html(content)

        if not data_api_note_shares.record_visit(share_id):
            raise HTTPException(status_code=404, detail="Shared note not found")
        return SharedNoteResponse(
            share_id=share.token,
            title=title,
            note_type=note_type,
            content=sanitized,
            expires_at=share.expires_at.isoformat() + "Z" if share.expires_at else None,
            owner_display_name=owner_username,
        )

    with Session(engine) as session:
        share = _require_active_share(session, share_id)
        _require_untrashed_source(share, session)
        owner_username = get_note_owner_username(session, share.owner_clerk_user_id)
        if not owner_username:
            raise HTTPException(status_code=404, detail="Shared note not found")

        note_data = find_note_file(owner_username, share.source_task_id)
        if note_data is None:
            raise HTTPException(status_code=404, detail="Shared note not found")

        file_name, note_type, content = note_data
        title = file_name.rsplit(".", 1)[0]
        sanitized = sanitize_shared_markdown(content) if note_type == "markdown" else sanitize_shared_html(content)

        visit = session.connection().execute(text(data_api_note_shares.VISIT_SQL), {"token": share_id, "now": utc_now()})
        if visit.first() is None:
            raise HTTPException(status_code=404, detail="Shared note not found")
        response = SharedNoteResponse(
            share_id=share.token,
            title=title,
            note_type=note_type,
            content=sanitized,
            expires_at=share.expires_at.isoformat() + "Z" if share.expires_at else None,
            owner_display_name=owner_username,
        )
        session.commit()
        return response


@router.post("/shared/{share_id}/import", response_model=SharedImportResponse)
def import_shared_note(
    share_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> SharedImportResponse:
    if _data_api_runtime():
        share = _data_api_require_active_share(share_id)
        _require_untrashed_source(share)
        owner_username = _data_api_owner_username(share.owner_clerk_user_id)
        if not owner_username:
            raise HTTPException(status_code=404, detail="Shared note not found")

        note_data = find_note_file(owner_username, share.source_task_id)
        if note_data is None:
            raise HTTPException(status_code=404, detail="Shared note not found")

        file_name, note_type, content = note_data
        title = file_name.rsplit(".", 1)[0]
        imported_content, imported_type = sanitize_for_import(content, note_type, title)
        imported_name = imported_file_name(title, imported_type)
        try:
            imported_task_id = _data_api_build_imported_task(
                clerk_user_id=current_user.clerk_user_id,
                username=current_user.username,
                source_task_id=share.source_task_id,
                title=title,
                file_name=imported_name,
                content=imported_content,
            )
        except NamedLockTimeout as exc:
            raise _named_lock_timeout(f"importing shared note {share.source_task_id}") from exc
        _revive_trashed_import(current_user, imported_task_id)

        return SharedImportResponse(
            success=True,
            imported_task_id=imported_task_id,
            folder_name="Shared Notes",
        )

    with Session(engine) as session:
        share = _require_active_share(session, share_id)
        _require_untrashed_source(share, session)
        owner_username = get_note_owner_username(session, share.owner_clerk_user_id)
        if not owner_username:
            raise HTTPException(status_code=404, detail="Shared note not found")

        note_data = find_note_file(owner_username, share.source_task_id)
        if note_data is None:
            raise HTTPException(status_code=404, detail="Shared note not found")

        file_name, note_type, content = note_data
        title = file_name.rsplit(".", 1)[0]
        imported_content, imported_type = sanitize_for_import(content, note_type, title)
        imported_name = imported_file_name(title, imported_type)
        try:
            imported_task = build_imported_task(
                session,
                current_user.clerk_user_id,
                current_user.username,
                share.source_task_id,
                title,
                imported_name,
                imported_content,
            )
        except NamedLockTimeout as exc:
            raise _named_lock_timeout(f"importing shared note {share.source_task_id}") from exc
        session.commit()
        _revive_trashed_import(current_user, imported_task.id)

        return SharedImportResponse(
            success=True,
            imported_task_id=imported_task.id,
            folder_name="Shared Notes",
        )


@router.post("/task/{task_id}/shared-media/rebuild", response_model=SharedRebuildResponse)
def rebuild_shared_media(
    task_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> SharedRebuildResponse:
    if _data_api_runtime():
        task = data_api_tasks.get_task(task_id)
        if (
            not task
            or task.get("clerk_user_id") != current_user.clerk_user_id
            or not task.get("shared_source_task_id")
        ):
            raise HTTPException(status_code=404, detail="Shared note import not found")
    else:
        with Session(engine) as session:
            task = session.exec(
                select(TaskJob).where(
                    TaskJob.id == task_id,
                    TaskJob.clerk_user_id == current_user.clerk_user_id,
                )
            ).first()
            if not task or not task.shared_source_task_id:
                raise HTTPException(status_code=404, detail="Shared note import not found")

    try:
        with _get_task_lock(current_user.username, task_id):
            current = note_store.read_current_note(current_user.username, task_id)
            if current is None:
                raise HTTPException(status_code=404, detail="Note not found")

            note_type = _get_note_type(current.file_name)
            rebuilt, stats = rebuild_shared_media_references(
                current_user.username, task_id, note_type, current.content
            )
            if rebuilt != current.content:
                note_store.save_note(
                    current_user.username,
                    task_id,
                    rebuilt,
                    source="replace",
                    expected_version=current.version,
                    file_name=current.file_name,
                )
    except NoteVersionConflict as exc:
        raise HTTPException(
            status_code=409,
            detail="Note changed during rebuild; retry",
            headers={"X-Server-Version": str(exc.server_version)},
        ) from exc
    except NamedLockTimeout as exc:
        raise _named_lock_timeout(f"rebuilding shared media for task {task_id}") from exc

    return SharedRebuildResponse(
        success=True,
        restored_citations=stats["citations"],
        restored_media=stats["media"],
    )


@router.post("/task/{task_id}/shared-media/pdf", response_model=SharedPdfAttachmentResponse)
def attach_shared_pdf(
    task_id: str,
    body: SharedPdfAttachmentRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> SharedPdfAttachmentResponse:
    if _data_api_runtime():
        task = data_api_tasks.get_task(task_id)
        if (
            not task
            or task.get("clerk_user_id") != current_user.clerk_user_id
            or not task.get("shared_source_task_id")
        ):
            raise HTTPException(status_code=404, detail="Shared note import not found")
    else:
        with Session(engine) as session:
            task = session.exec(
                select(TaskJob).where(
                    TaskJob.id == task_id,
                    TaskJob.clerk_user_id == current_user.clerk_user_id,
                )
            ).first()
            if not task or not task.shared_source_task_id:
                raise HTTPException(status_code=404, detail="Shared note import not found")

    if (
        ".." in body.original_name
        or "/" in body.original_name
        or "\\" in body.original_name
        or not body.original_name.lower().endswith(".pdf")
    ):
        raise HTTPException(status_code=400, detail="Only PDF files can be attached")

    expected_key = build_s3_key(current_user.username, task_id, body.original_name)
    if body.s3_key != expected_key:
        raise HTTPException(status_code=403, detail="Uploaded file does not belong to this imported note")

    note_data = find_note_file(current_user.username, task_id)
    if note_data is None:
        raise HTTPException(status_code=404, detail="Note not found")

    try:
        pdf_hash, hash_name, manifest = attach_shared_pdf_file(
            current_user.username,
            task_id,
            body.s3_key,
            body.original_name,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    try:
        with _get_task_lock(current_user.username, task_id):
            current = note_store.read_current_note(current_user.username, task_id)
            if current is None:
                raise HTTPException(status_code=404, detail="Note not found")

            note_type = _get_note_type(current.file_name)
            rebuilt, stats = rebuild_shared_media_references(
                current_user.username,
                task_id,
                note_type,
                current.content,
                manifest_override=manifest,
            )
            if rebuilt != current.content:
                note_store.save_note(
                    current_user.username,
                    task_id,
                    rebuilt,
                    source="replace",
                    expected_version=current.version,
                    file_name=current.file_name,
                )
    except NoteVersionConflict as exc:
        raise HTTPException(
            status_code=409,
            detail="Note changed during PDF attach; retry",
            headers={"X-Server-Version": str(exc.server_version)},
        ) from exc
    except NamedLockTimeout as exc:
        raise _named_lock_timeout(f"attaching shared PDF for task {task_id}") from exc

    return SharedPdfAttachmentResponse(
        success=True,
        pdf_hash=pdf_hash,
        original_name=body.original_name,
        hash_name=hash_name,
        restored_citations=stats["citations"],
    )
