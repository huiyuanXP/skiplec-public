"""Lens workspace API: notes, highlights, board and handoff card of a paper, stored per user.

Every route is scoped to the authenticated user: a paper that belongs to someone else answers 404,
exactly like one that does not exist.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager

from fastapi import APIRouter, Depends, HTTPException

from app.auth.dependencies import CurrentUser, get_current_user
from app.notes.highlight_undo import HighlightUndoUnavailable

from .annotation_locator import PaperTextUnavailable, anchor_is_current, load_paper_text, locate
from .document_routes import collect_paper_items, require_paper
from .lens_schemas import (
    AnnotationsOverview,
    LensAnnotation,
    LensLocateRequest,
    LensLocateResponse,
    LensWorkspaceResponse,
    LensWorkspaceSave,
    LensWorkspaceUndo,
    LensWorkspaceUndoResponse,
    PaperAnnotations,
)
from .lens_service import (
    LensWorkspaceConflictError,
    LensWorkspaceError,
    LensWorkspaceNotFoundError,
    LensWorkspacePaperReplacedError,
    LensWorkspaceTooLargeError,
    read_lens_document,
    read_paper_created_at,
    save_lens_workspace,
    undo_lens_annotations,
)
from .storage_service import PaperReaderStorageError, build_document_item

router = APIRouter()


@router.get("/task/{task_id}/lens-workspace", response_model=LensWorkspaceResponse)
def get_lens_workspace(
    task_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> LensWorkspaceResponse:
    """The stored workspace of the paper; an empty one at version 0 until the first save."""
    require_paper(current_user.username, task_id)
    try:
        # Read the paper marker before the workspace: if the paper is purged and uploaded again
        # between the two reads, the browser still gets the old marker and its next save is rejected.
        paper_created_at = read_paper_created_at(current_user.username, task_id)
        version, workspace = read_lens_document(current_user.username, task_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Paper not found") from exc
    except LensWorkspaceError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return LensWorkspaceResponse(
        task_id=task_id, version=version, paper_created_at=paper_created_at, workspace=workspace
    )


@contextmanager
def _lens_write(username: str, task_id: str) -> Iterator[None]:
    require_paper(username, task_id)
    try:
        yield
    except HighlightUndoUnavailable as exc:
        raise HTTPException(status_code=410, detail="This highlight change can no longer be undone") from exc
    except LensWorkspaceNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except LensWorkspacePaperReplacedError as exc:
        raise HTTPException(
            status_code=409,
            detail={"reason": "paper_replaced", "current_version": exc.current_version},
        ) from exc
    except LensWorkspaceConflictError as exc:
        raise HTTPException(
            status_code=409,
            detail={"reason": "version_conflict", "current_version": exc.current_version},
        ) from exc
    except LensWorkspaceTooLargeError as exc:
        raise HTTPException(status_code=413, detail=str(exc)) from exc
    except LensWorkspaceError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.put("/task/{task_id}/lens-workspace", response_model=LensWorkspaceResponse)
def put_lens_workspace(
    task_id: str,
    body: LensWorkspaceSave,
    current_user: CurrentUser = Depends(get_current_user),
) -> LensWorkspaceResponse:
    """Save the whole workspace; a stale `base_version` means another tab saved first (409)."""
    with _lens_write(current_user.username, task_id):
        version = save_lens_workspace(
            current_user.username, task_id, body.base_version, body.workspace, body.paper_created_at, body.undo_group_id
        )
    return LensWorkspaceResponse(
        task_id=task_id,
        version=version,
        paper_created_at=body.paper_created_at,
        workspace=body.workspace,
    )


@router.post("/task/{task_id}/lens-workspace/undo", response_model=LensWorkspaceUndoResponse)
def undo_lens_workspace(
    task_id: str,
    body: LensWorkspaceUndo,
    current_user: CurrentUser = Depends(get_current_user),
) -> LensWorkspaceUndoResponse:
    """Undo one annotation edit while preserving unrelated changes to the workspace."""
    with _lens_write(current_user.username, task_id):
        return undo_lens_annotations(current_user.username, task_id, body.paper_created_at, body.undo_group_id)


@router.post("/task/{task_id}/lens-workspace/locate-annotations", response_model=LensLocateResponse)
def locate_lens_annotations(
    task_id: str,
    body: LensLocateRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> LensLocateResponse:
    """Locate a browser's legacy highlight anchors in the parsed paper; nothing is stored."""
    require_paper(current_user.username, task_id)
    try:
        item = build_document_item(current_user.username, task_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Paper not found") from exc
    except (PaperReaderStorageError, OSError) as exc:
        raise HTTPException(status_code=503, detail="Paper storage is unavailable") from exc
    try:
        paper = load_paper_text(current_user.username, item)
    except PaperTextUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    located: list[LensAnnotation] = []
    for entry in body.annotations:
        dumped = entry.model_dump(by_alias=True)
        current_anchor = "anchor" in entry.model_fields_set and anchor_is_current(entry.anchor)
        anchor = entry.anchor if current_anchor else locate(dumped, paper)
        located.append(LensAnnotation.model_validate({**dumped, "anchor": anchor}))
    return LensLocateResponse(annotations=located)


@router.get("/lens-annotations", response_model=AnnotationsOverview)
def list_lens_annotations(
    current_user: CurrentUser = Depends(get_current_user),
) -> AnnotationsOverview:
    """The highlights, selection notes and block notes of every paper that has any."""
    items = collect_paper_items(current_user)

    try:
        papers: list[PaperAnnotations] = []
        for item in items:
            _, workspace = read_lens_document(current_user.username, item.task_id)
            if not workspace.annotations and not workspace.notes:
                continue
            papers.append(
                PaperAnnotations(
                    task_id=item.task_id,
                    file_name=item.file_name,
                    title=item.display_name,
                    annotations=workspace.annotations,
                    notes=workspace.notes,
                )
            )
        return AnnotationsOverview(papers=papers)
    except LensWorkspaceError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
