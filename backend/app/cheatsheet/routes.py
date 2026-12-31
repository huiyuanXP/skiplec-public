"""Cheat-sheet API: start generating a sheet for one note or one course, list and read stored sheets.

Mounted at `/api/cheatsheets`. Generation is a `cheatsheet_generation` task: POST answers 202
with the task id and the client follows it on `GET /api/file_parser/task/{task_id}`; the
finished task's `result.sheet_id` names the sheet to read here. Every route is scoped to the
authenticated user; a note or course that belongs to someone else answers 404.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field

from app.auth.dependencies import CurrentUser, get_current_user
from app.cheatsheet.artifacts import SheetArtifacts, SheetMeta
from app.cheatsheet.service import CheatSheetService, EmptyScopeError, Scope, ScopeNotFoundError, ScopeType
from app.cheatsheet.tasks import DispatchError, start_generation
from app.document_parsing.helpers import (
    USER_NOTE_GENERATION_MODELS,
    check_negative_balance,
    validate_user_model_access,
)
from app.kernel.note_source import UserNoteSource
from app.learning.knowledge_backend import get_knowledge_store
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch
from app.llm.model_defaults_service import resolve_model_default
from app.llm.purpose_registry import PurposeDefinition, register_purpose
from app.notes import trash
from app.notes.trash_store import get_trash_store
from app.shared.content_disposition import content_disposition

register_purpose(PurposeDefinition("cheatsheet", platform_note_models=True))

router = APIRouter()


def get_cheatsheet_service(current_user: CurrentUser = Depends(get_current_user)) -> CheatSheetService:
    return CheatSheetService(
        knowledge=get_knowledge_store(),
        notes=UserNoteSource(current_user, strict=True),
        artifacts=SheetArtifacts(current_user.username),
    )


class ScopeBody(BaseModel):
    type: ScopeType
    id: str = Field(..., min_length=1, max_length=256)


class GenerateRequest(BaseModel):
    scope: ScopeBody
    # Defaults to the user's saved cheat-sheet model, then the first note-generation model.
    model: str | None = Field(default=None, min_length=1, max_length=128)
    provider: str | None = Field(default=None, min_length=1, max_length=64)


class SheetSummary(BaseModel):
    id: str
    scope_type: ScopeType
    scope_id: str
    title: str
    model: str
    created_at: str
    total_tokens: int
    note_count: int
    point_count: int
    omitted_points: int
    personalized: bool
    sources_truncated: bool


class SheetResponse(SheetSummary):
    markdown: str


class GenerationStarted(BaseModel):
    task_id: str
    status: str
    # True when an in-flight task for the same note or course and model was returned.
    existing: bool


class SheetDeleted(BaseModel):
    success: bool


def _live_sheet(current_user: CurrentUser, service: CheatSheetService, sheet_id: str) -> tuple[SheetMeta, str]:
    stored = service.get_sheet(sheet_id)
    if stored is None or get_trash_store().is_trashed(current_user.clerk_user_id, "cheatsheet", sheet_id):
        raise HTTPException(status_code=404, detail="Cheat sheet not found")
    return stored


def _summary(meta: SheetMeta) -> dict:
    return {
        "id": meta.id,
        "scope_type": meta.scope_type,
        "scope_id": meta.scope_id,
        "title": meta.title,
        "model": meta.model,
        "created_at": meta.created_at,
        "total_tokens": meta.total_tokens,
        "note_count": meta.note_count,
        "point_count": meta.point_count,
        "omitted_points": meta.omitted_points,
        "personalized": meta.personalized,
        "sources_truncated": meta.sources_truncated,
    }


@router.post("", response_model=GenerationStarted, status_code=202)
def generate_sheet(
    body: GenerateRequest,
    current_user: CurrentUser = Depends(get_current_user),
    service: CheatSheetService = Depends(get_cheatsheet_service),
) -> GenerationStarted:
    """Queue a cheat sheet from the scope's notes and the user's mastery."""
    if body.model:
        model = body.model
        provider = body.provider or ""
    else:
        saved = resolve_model_default(
            current_user.clerk_user_id, current_user.username, "cheatsheet", role=current_user.effective_role
        )
        model = saved.model or USER_NOTE_GENERATION_MODELS[0]["id"]
        provider = body.provider or saved.endpoint_id
    provider = resolve_endpoint_for_dispatch(current_user.clerk_user_id, provider, model)
    validate_user_model_access(current_user.effective_role, model, "note_generation", provider)
    scope = Scope(body.scope.type, body.scope.id)
    try:
        service.check_scope(scope)
    except ScopeNotFoundError:
        raise HTTPException(status_code=404, detail="Note or course not found") from None
    except EmptyScopeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    # Billing follows the model call, so a negative balance is refused up front.
    check_negative_balance(current_user.clerk_user_id)
    try:
        started = start_generation(current_user.clerk_user_id, scope, model=model, provider=provider)
    except DispatchError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return GenerationStarted(task_id=started.task_id, status=started.status, existing=started.existing)


@router.get("", response_model=list[SheetSummary])
def list_sheets(
    scope_type: ScopeType | None = None,
    scope_id: str | None = Query(default=None, max_length=256),
    current_user: CurrentUser = Depends(get_current_user),
    service: CheatSheetService = Depends(get_cheatsheet_service),
) -> list[SheetSummary]:
    """The user's newest sheets, optionally only those of one note or course."""
    if (scope_type is None) != (scope_id is None):
        raise HTTPException(status_code=422, detail="scope_type and scope_id go together")
    scope = Scope(scope_type, scope_id) if scope_type is not None and scope_id is not None else None
    trashed = set(get_trash_store().trashed_ids(current_user.clerk_user_id, "cheatsheet"))
    return [SheetSummary(**_summary(meta)) for meta in service.list_sheets(scope) if meta.id not in trashed]


@router.get("/{sheet_id}", response_model=SheetResponse)
def get_sheet(
    sheet_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    service: CheatSheetService = Depends(get_cheatsheet_service),
) -> SheetResponse:
    meta, markdown = _live_sheet(current_user, service, sheet_id)
    return SheetResponse(**_summary(meta), markdown=markdown)


@router.delete("/{sheet_id}", response_model=SheetDeleted)
def delete_sheet(
    sheet_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    service: CheatSheetService = Depends(get_cheatsheet_service),
) -> SheetDeleted:
    """Move one of the user's sheets to the trash; restore within seven days or purge afterwards."""
    meta, _ = _live_sheet(current_user, service, sheet_id)
    if not trash.trash_artifact(current_user.clerk_user_id, "cheatsheet", sheet_id, meta.title):
        raise HTTPException(status_code=404, detail="Cheat sheet not found")
    return SheetDeleted(success=True)


@router.get("/{sheet_id}/download")
def download_sheet(
    sheet_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    service: CheatSheetService = Depends(get_cheatsheet_service),
) -> Response:
    """The sheet's Markdown as an attachment with a sanitized file name."""
    meta, markdown = _live_sheet(current_user, service, sheet_id)
    return Response(
        content=markdown,
        media_type="text/markdown; charset=utf-8",
        headers={
            "Content-Disposition": content_disposition(
                f"{meta.title}.md", fallback=f"cheatsheet-{meta.id}"
            ),
            "X-Content-Type-Options": "nosniff",
        },
    )
