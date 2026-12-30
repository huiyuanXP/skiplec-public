"""Note highlights API: list, create, recolor, delete and undo sidecar annotations.

Every route is scoped to the authenticated user's own note and passes through ``trash.NoteRoute``,
so another user's note, a missing note, a trashed note and an uploaded paper all answer 404.
Writes perform read-modify-write under the same note lock as note saves and purges.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path
from pydantic import BaseModel, Field, model_validator

from app.auth.dependencies import get_current_username
from app.core.errors import capture_error
from app.notes import highlight_store, trash
from app.notes.highlight_store import (
    MAX_ANCHOR_CONTEXT_LENGTH,
    MAX_HIGHLIGHT_ID_LENGTH,
    MAX_NOTE_HIGHLIGHTS,
    MAX_QUOTE_LENGTH,
    HighlightAnchorsResult,
    HighlightAnchorUpdate,
    HighlightChangeResult,
    HighlightColor,
    HighlightCreateResult,
    HighlightLimitError,
    HighlightNotFoundError,
    HighlightPassage,
    HighlightStorageError,
    HighlightUndoResult,
    HighlightUpdateResult,
    NoteHighlight,
    NoteNotFoundError,
)
from app.notes.highlight_undo import HighlightUndoUnavailable
from app.notes.note_helpers import MAX_NOTE_CONTENT_LENGTH
from app.persistence.locking import NamedLockTimeout
from app.shared.logger import get_logger

logger = get_logger(__name__)
router = APIRouter(route_class=trash.NoteRoute)


class NoteHighlightsResponse(BaseModel):
    highlights: list[NoteHighlight]


class CreateNoteHighlightRequest(HighlightPassage):
    color: HighlightColor
    more: list[HighlightPassage] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_passages(self) -> CreateNoteHighlightRequest:
        passages = [self, *self.more]
        if sum(len(passage.quote) for passage in passages) > MAX_QUOTE_LENGTH:
            raise ValueError(f"highlight quotes may total at most {MAX_QUOTE_LENGTH} characters")
        intervals = sorted(
            (passage.start, passage.start + highlight_store._utf16_length(passage.quote))
            for passage in passages
        )
        previous_end = -1
        for start, end in intervals:
            if start < previous_end:
                raise ValueError("highlight passages must not overlap")
            previous_end = end
        return self


class UpdateNoteHighlightRequest(BaseModel):
    color: HighlightColor | None = None
    start: int | None = Field(default=None, ge=0, le=MAX_NOTE_CONTENT_LENGTH)
    prefix: str | None = Field(default=None, max_length=MAX_ANCHOR_CONTEXT_LENGTH)
    suffix: str | None = Field(default=None, max_length=MAX_ANCHOR_CONTEXT_LENGTH)

    @model_validator(mode="after")
    def require_a_change(self) -> UpdateNoteHighlightRequest:
        if self.color is None and self.start is None and self.prefix is None and self.suffix is None:
            raise ValueError("at least one highlight field is required")
        return self


class UpdateNoteHighlightAnchorsRequest(BaseModel):
    updates: list[HighlightAnchorUpdate] = Field(..., max_length=MAX_NOTE_HIGHLIGHTS)


HighlightId = Annotated[str, Field(min_length=1, max_length=MAX_HIGHLIGHT_ID_LENGTH)]


class DeleteNoteHighlightsRequest(BaseModel):
    ids: list[HighlightId] = Field(min_length=1, max_length=MAX_NOTE_HIGHLIGHTS)


class UndoNoteHighlightsRequest(BaseModel):
    group_id: HighlightId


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


def _lock_timeout(task_id: str) -> HTTPException:
    logger.warning("Timed out waiting for note lock updating highlights of task %s", task_id)
    return HTTPException(
        status_code=503,
        detail="Another operation is in progress for this note; retry shortly",
        headers={"Retry-After": "1"},
    )


def _unavailable(exc: Exception, action: str, task_id: str) -> HTTPException:
    capture_error(exc, context=f"note-highlights-{action}")
    logger.error("Failed to %s highlights of task %s: %s", action, task_id, exc)
    return HTTPException(status_code=503, detail="Highlights are temporarily unavailable")


@contextmanager
def _highlight_request(task_id: str, action: str) -> Iterator[None]:
    _validate_task_id(task_id)
    try:
        yield
    except (NoteNotFoundError, HighlightNotFoundError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except HighlightLimitError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except HighlightUndoUnavailable as exc:
        raise HTTPException(status_code=410, detail="This highlight change can no longer be undone") from exc
    except NamedLockTimeout as exc:
        raise _lock_timeout(task_id) from exc
    except HighlightStorageError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise _unavailable(exc, action, task_id) from exc


@router.get("/task/{task_id}/highlights", response_model=NoteHighlightsResponse)
def list_note_highlights(
    task_id: str,
    username: str = Depends(get_current_username),
) -> NoteHighlightsResponse:
    with _highlight_request(task_id, "list"):
        highlights = highlight_store.list_highlights(username, task_id)
    return NoteHighlightsResponse(highlights=highlights)


@router.post("/task/{task_id}/highlights", response_model=HighlightCreateResult, status_code=201)
def create_note_highlight(
    task_id: str,
    body: CreateNoteHighlightRequest,
    username: str = Depends(get_current_username),
) -> HighlightCreateResult:
    with _highlight_request(task_id, "create"):
        return highlight_store.create_highlight(
            username,
            task_id,
            color=body.color,
            passages=[body, *body.more],
        )


@router.patch("/task/{task_id}/highlights/anchors", response_model=HighlightAnchorsResult)
def update_note_highlight_anchors(
    task_id: str,
    body: UpdateNoteHighlightAnchorsRequest,
    username: str = Depends(get_current_username),
) -> HighlightAnchorsResult:
    with _highlight_request(task_id, "update-anchors"):
        return highlight_store.update_highlight_anchors(username, task_id, body.updates)


@router.patch("/task/{task_id}/highlights/{highlight_id}", response_model=HighlightUpdateResult)
def update_note_highlight(
    task_id: str,
    highlight_id: Annotated[str, Path(..., min_length=1, max_length=MAX_HIGHLIGHT_ID_LENGTH)],
    body: UpdateNoteHighlightRequest,
    username: str = Depends(get_current_username),
) -> HighlightUpdateResult:
    with _highlight_request(task_id, "update"):
        return highlight_store.update_highlight(
            username,
            task_id,
            highlight_id,
            color=body.color,
            start=body.start,
            prefix=body.prefix,
            suffix=body.suffix,
        )


@router.post("/task/{task_id}/highlights/delete", response_model=HighlightChangeResult)
def delete_note_highlights(
    task_id: str,
    body: DeleteNoteHighlightsRequest,
    username: str = Depends(get_current_username),
) -> HighlightChangeResult:
    with _highlight_request(task_id, "delete"):
        return highlight_store.delete_highlights(username, task_id, body.ids)


@router.post("/task/{task_id}/highlights/undo", response_model=HighlightUndoResult)
def undo_note_highlights(
    task_id: str,
    body: UndoNoteHighlightsRequest,
    username: str = Depends(get_current_username),
) -> HighlightUndoResult:
    with _highlight_request(task_id, "undo"):
        return highlight_store.undo_highlights(username, task_id, body.group_id)
